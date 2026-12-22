// BugPacket — background service worker.
//
// All capture work is orchestrated here behind a small message API. The
// popup is just one client of this API; the local agent bridge
// will be another client calling the same handlers, so nothing here needs
// a rewrite when it lands.
//
// Message API (chrome.runtime.sendMessage):
//   { type: "ac:capture-visible",    tabId } -> { ok, dataUrl, filename }
//   { type: "ac:capture-fullpage",   tabId } -> { ok, filename, width, height, truncated }
//   { type: "ac:start-element-picker", tabId } -> { ok }
//        (result is delivered later as a download + in-page toast,
//         because the popup closes while the user picks an element)
//   { type: "ac:extract-text",       tabId } -> { ok, text, title, url, charCount, truncated, fromSelection }
//   { type: "ac:element-selected",   rect }  <- sent by the content script
//
// Evidence mode (free unlimited captures/basic reports; advanced checks/sharing free 15/month, Pro unlimited):
//   { type: "ac:evidence-status",    tabId } -> { ok, enabled, armed, counts, otherRecordingTabs, usage }
//   { type: "ac:evidence-toggle",    tabId, enable } -> { ok, enabled, armed }
//   { type: "ac:evidence-ping" }                     <- gate/content relay (no content)
//   { type: "ac:evidence-gate-query" }               <- document_start gate; worker
//        confirms this tab's session + issues activation nonce
//   { type: "ac:complete-report-filing", tabId, action, reportUseToken }
//        -> counts a free report (Markdown copy) + clears draft
//   { type: "ac:clear-report-draft", tabId } -> { ok, draftCleared }
//   { type: "ac:export-bundle",      tabId } -> { ok, filename, consoleCount, networkCount, screenshotSource }
//   { type: "ac:copy-markdown",      tabId } -> { ok, markdown }
//   { type: "ac:share-report",       tabId } -> { ok, markdown, title, sourceUrl, reportUseToken }
//   { type: "ac:html-report",        tabId } -> { ok, markdown, title, sourceUrl, reportUseToken }
//        (popup builds a fragment share link locally; no upload, no agent push;
//         counts as one filed report only after the link copy is confirmed)
//   { type: "ac:prepare-tracker-issue", tabId, tracker, settings }
//        -> { ok, url, title, body, fullMarkdown, truncated, warning }
//   { type: "ac:accessibility-check", tabId } -> { ok, markdown, summary, counts, screenshotFilename, usage, reportUseToken }
//        (axe-core single-page check; counts as one filed report when copied)
//   { type: "ac:visual-baseline", tabId } -> { ok, baseline }  (save visible tab as before-image; free, not a report)
//   { type: "ac:visual-status" }          -> { ok, baseline }
//   { type: "ac:visual-clear-baseline" }  -> { ok }
//   { type: "ac:visual-compare", tabId }  -> { ok, markdown, summary, changedPercent, regions, diffFilename, usage, reportUseToken }
//        (local pixel diff vs baseline; counts as one filed report when copied)
//   { type: "ac:page-check", tabId, kind: "performance"|"seo"|"links" } -> { ok, markdown, summary, usage, reportUseToken }
//        (local page checks; link check requests the page's own links, max 50)
//   { type: "ac:capture-for-editor", tabId } -> { ok }  (opens annotation editor)
//   { type: "ac:editor-get-image" }          -> { ok, dataUrl, sourceTabId, capturedAt }
//   { type: "ac:editor-save-image", dataUrl, sourceTabId } -> { ok }
//
// Local MCP bridge (bugpacket-mcp on 127.0.0.1, see bridge-client.js):
//   { type: "ac:bridge-status" }                  -> { ok, state, connected, port, ... }
//   { type: "ac:bridge-connect", port, token }    -> { ok, state, connected, ... }
//   { type: "ac:bridge-disconnect" }              -> { ok, state, connected, ... }
//   { type: "ac:send-to-agent", tabId }           -> { ok, stepCount, consoleCount, networkCount, screenshotIncluded }
//
// Pro licensing (Polar license keys, see license.js):
//   { type: "ac:license-status" }                 -> { ok, paid, status, source, pricing, ... }
//   { type: "ac:license-open-checkout" }          -> { ok, url }  (opens Polar checkout tab)
//   { type: "ac:license-activate", key }          -> { ok, paid, ... } | { ok:false, code, error }
//   { type: "ac:license-deactivate" }             -> { ok, paid:false, confirmed, ... }
// Pro handlers reject free users with { ok:false, code:"pro_required" };
// free-cap exhaustion rejects with code:"free_cap_reached".
//
// Every handler resolves to { ok: true, ... } or { ok: false, error }.

importScripts("evidence-lib.js", "accessibility-lib.js", "visual-diff-lib.js", "page-checks-lib.js", "bridge-client.js", "license.js");
const AC = globalThis.ACEvidence;
const LIC = globalThis.BugPacketLicense;
const A11Y = globalThis.BugPacketA11y;
const VDIFF = globalThis.BugPacketVisualDiff;
const PCHECKS = globalThis.BugPacketPageChecks;

const MAX_STITCH_PX = 16000; // device px; Chrome canvases cap out ~16384
const CAPTURE_INTERVAL_MS = 600; // captureVisibleTab quota is 2 calls/sec

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ helpers
function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}` +
    `-${String(d.getMilliseconds()).padStart(3, "0")}`
  );
}

// Unique download names: millisecond timestamp plus a short random suffix,
// so two exports in the same second never collide and Chrome never has to
// rename the file to "... (1).zip" behind our back (which would make the
// filename shown in the popup/toast wrong).
function downloadFilename(kind, ext) {
  const suffix = crypto
    .getRandomValues(new Uint32Array(1))[0]
    .toString(36)
    .padStart(6, "0")
    .slice(-6);
  return `bugpacket-${kind}-${timestamp()}-${suffix}.${ext}`;
}

// Fail closed on restricted pages. Only http/https pages are capturable;
// browser-internal pages (chrome://, about:, devtools:), the Web Store,
// file:// pages, and tabs whose URL isn't exposed to us (tab.url missing —
// which is exactly what happens on chrome:// pages without host access)
// all get the friendly error instead of slipping through.
const RESTRICTED_PAGE_ERROR =
  "This page can't be captured (browser-internal or Web Store page). Open a regular website and try again.";

function isCapturableUrl(url) {
  if (!url) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.hostname === "chromewebstore.google.com") return false;
  if (
    parsed.hostname === "chrome.google.com" &&
    parsed.pathname.startsWith("/webstore")
  ) {
    return false;
  }
  return true;
}

async function assertTabCapturable(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!isCapturableUrl(tab?.url)) throw new Error(RESTRICTED_PAGE_ERROR);
  return tab;
}

function friendlyError(err) {
  const msg = String(err?.message || err || "Unknown error");
  if (/Cannot access|chrome:\/\/|extensions gallery|webstore/i.test(msg)) {
    return "This page can't be captured (browser-internal or Web Store page). Try a regular website.";
  }
  if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/i.test(msg)) {
    return "Capturing too fast — wait a second and try again.";
  }
  if (/No tab with id|tab was closed/i.test(msg)) {
    return "The tab was closed before the capture finished.";
  }
  return msg;
}

// ------------------------------------------------------------ Pro licensing
// Polar license keys (see license.js): checkout on Polar, key pasted
// into the popup, activation/validation against api.polar.sh.
// Free unlimited captures and basic reports: screenshot, annotation,
// blur, console/network logs, reproduction steps and basic Markdown
// copy never count and are never blocked. Advanced QA checks and
// sharing (Check everything, accessibility, visual diff, performance/
// SEO/broken-link checks, share links, HTML reports, evidence ZIP,
// tracker issue creation, AI-agent handoff) are free for up to 15
// advanced reports/month; Pro ($9.9/mo or $99/yr) makes advanced
// features unlimited. Check everything counts as one advanced report.
// Enforcement lives here in the worker, so hiding buttons in the
// popup is never the only gate.
// Permission note: license validation fetches https://api.polar.sh
// from this worker. MV3 cross-origin fetch from an extension origin
// needs a host permission unless the API serves CORS headers for
// extension origins; Polar does not document that, and other Polar
// extensions declare the host permission, so the manifest declares
// exactly "https://api.polar.sh/*" — the only host permission. The
// request carries only the license key + organization_id; no
// evidence data is ever sent.
//
// Test hook: the harness seeds mock Polar responses in storage, but
// they are honored ONLY when the loaded manifest carries
// version_name "harness-test" (added by the harness to its own temp
// copy). The shipped manifest has no version_name, so the mock can
// never unlock a production build.
const licenseStorage = {
  async get(key) {
    const stored = await chrome.storage.local.get(key);
    return stored?.[key];
  },
  async set(key, value) {
    await chrome.storage.local.set({ [key]: value });
  },
  async remove(key) {
    await chrome.storage.local.remove(key);
  },
};

async function licenseFetch(url, opts) {
  const manifest = chrome.runtime.getManifest();
  if (manifest.version_name === LIC.TEST_MANIFEST_VERSION_NAME) {
    const mock = await licenseStorage.get(LIC.TEST_MOCK_KEY).catch(() => null);
    if (mock && mock.enabled) return LIC.createMockFetch(mock)(url, opts);
  }
  return fetch(url, opts);
}

const licenseClient = LIC.createLicenseClient({
  fetchImpl: licenseFetch,
  storage: licenseStorage,
});

// Current license state; revalidates with Polar when stale (the
// client memoizes via lastValidatedAt). Offline failures fall back
// to the 7-day paid grace period (see license.js).
async function getLicenseState() {
  return licenseClient.getLicenseState();
}

async function readFreeUsage() {
  try {
    const stored = await chrome.storage.local.get(LIC.FREE_USAGE_KEY);
    return LIC.normalizeFreeUsage(stored?.[LIC.FREE_USAGE_KEY], Date.now());
  } catch {
    return LIC.normalizeFreeUsage(null, Date.now());
  }
}

async function freeAllowance(state) {
  const usage = await readFreeUsage();
  return LIC.freeReportAllowance({
    paid: !!state?.paid,
    usage,
    now: Date.now(),
  });
}

async function handleLicenseStatus() {
  const state = await getLicenseState();
  return {
    ...state,
    pricing: LIC.PRO_PRICING,
    checkoutUrl: LIC.POLAR_CHECKOUT_URL,
    proFeatures: LIC.PRO_FEATURES,
    usage: await freeAllowance(state),
    feedback: {
      url: LIC.FEEDBACK_URL,
      email: LIC.FEEDBACK_EMAIL,
      configured: LIC.isFeedbackConfigured(),
    },
  };
}

// One-time tokens for advanced reports: the worker issues a token
// with the generated report and only counts it when the popup
// confirms the copy/download/open succeeded
// (ac:complete-report-filing). Basic captures/basic Markdown copies
// never receive a token and never count.
const pendingReportUses = new Map(); // token -> {tabId, createdAt}
const REPORT_USE_TOKEN_TTL_MS = 10 * 60 * 1000;

function issueReportUseToken(tabId) {
  const token =
    "use-" +
    [...crypto.getRandomValues(new Uint8Array(12))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  pendingReportUses.set(token, { tabId, createdAt: Date.now() });
  return token;
}

async function assertAdvancedAvailable(state) {
  const allowance = await freeAllowance(state);
  if (!allowance.allowed) {
    const err = new Error(
      `You've used ${allowance.used} of ${allowance.limit} free advanced ` +
        `reports this month. Basic captures and Markdown copies stay ` +
        `unlimited; Pro (${LIC.PRO_PRICING.summary}) makes advanced ` +
        `QA checks and sharing unlimited.`
    );
    err.code = "free_cap_reached";
    err.feature = "unlimited-advanced";
    err.usage = allowance;
    throw err;
  }
  return allowance;
}

function hasAdvancedSections(meta) {
  return !!(meta?.accessibility || meta?.visualDiff || meta?.pageChecks);
}

async function countAdvancedUse(state, allowance) {
  if (allowance?.unlimited) return allowance;
  const current = await readFreeUsage();
  const next = LIC.incrementFreeUsage(current, Date.now());
  await chrome.storage.local
    .set({ [LIC.FREE_USAGE_KEY]: next })
    .catch(() => {});
  return freeAllowance(state);
}

async function handleLicenseOpenCheckout() {
  await chrome.tabs.create({ url: LIC.POLAR_CHECKOUT_URL });
  return { url: LIC.POLAR_CHECKOUT_URL };
}

async function handleLicenseActivate(msg) {
  try {
    const state = await licenseClient.activateLicense(msg.key);
    return { ...state, usage: await freeAllowance(state) };
  } catch (err) {
    // User-facing activation failures keep their code so the popup
    // can show the message inline in the upgrade panel.
    const wrapped = new Error(err.message || "License activation failed.");
    wrapped.code = err.code || "license_error";
    throw wrapped;
  }
}

async function handleLicenseDeactivate() {
  const { confirmed, state } = await licenseClient.deactivateLicense();
  return { ...state, confirmed, usage: await freeAllowance(state) };
}

async function setBadge(ok, tabId) {
  try {
    const target = Number.isInteger(tabId) ? { tabId } : {};
    await chrome.action.setBadgeBackgroundColor({
      ...target,
      color: ok ? "#15803d" : "#b91c1c",
    });
    await chrome.action.setBadgeText({ ...target, text: ok ? "✓" : "!" });
    setTimeout(() => {
      // Restore the recording badge if this tab is still recording.
      if (Number.isInteger(tabId) && evidenceSessions.has(tabId)) {
        updateRecordingBadge(tabId).catch(() => {});
      } else {
        chrome.action.setBadgeText({ ...target, text: "" }).catch(() => {});
      }
    }, 3000);
  } catch {
    /* badge is best-effort feedback only */
  }
}

// Persistent per-tab recording badge: red "REC" while armed, amber "!"
// while recording is on but paused (e.g. cross-origin navigation removed
// access until the user next opens the popup on that tab).
async function updateRecordingBadge(tabId) {
  const session = evidenceSessions.get(tabId);
  try {
    if (!session) {
      await chrome.action.setBadgeText({ tabId, text: "" });
      return;
    }
    await chrome.action.setBadgeBackgroundColor({
      tabId,
      color: session.armed ? "#b91c1c" : "#b45309",
    });
    await chrome.action.setBadgeText({
      tabId,
      text: session.armed ? "REC" : "!",
    });
  } catch {
    /* tab may be gone */
  }
}

async function sendToTab(tabId, msg) {
  const res = await chrome.tabs.sendMessage(tabId, msg);
  if (!res) throw new Error("No response from the page. Reload the tab and try again.");
  if (!res.ok) throw new Error(res.error || "Page-side operation failed.");
  return res;
}

async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "ac:ping" });
    return; // already injected
  } catch {
    /* not injected yet — fall through */
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"],
  });
}

let lastCaptureAt = 0;
async function captureVisibleTab(tabId) {
  const wait = lastCaptureAt + CAPTURE_INTERVAL_MS - Date.now();
  if (wait > 0) await sleep(wait);
  const tab = await chrome.tabs.get(tabId);
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
    format: "png",
  });
  lastCaptureAt = Date.now();
  return dataUrl;
}

async function dataUrlToBitmap(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  return createImageBitmap(blob);
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function downloadPng(dataUrl, kind) {
  const filename = downloadFilename(kind, "png");
  await chrome.downloads.download({ url: dataUrl, filename, saveAs: false });
  return filename;
}

// ------------------------------------------------------- region stitch capture
// Captures a rectangle in document (CSS px) coordinates by scrolling the
// page tile by tile and stitching the frames on an OffscreenCanvas.
// Used for both full-page capture and element capture.
async function captureDocumentRegion(
  tabId,
  region,
  { hideFixedAfterFirst, hideFixedExceptSelected = false }
) {
  await ensureContentScript(tabId);
  const info = await sendToTab(tabId, { type: "ac:get-page-info" });
  const dpr = info.devicePixelRatio || 1;
  const viewW = info.innerWidth;
  const viewH = info.innerHeight;

  // Cap the stitched image at MAX_STITCH_PX device px per side.
  const maxCssW = Math.floor(MAX_STITCH_PX / dpr);
  const maxCssH = Math.floor(MAX_STITCH_PX / dpr);
  const width = Math.min(region.width, maxCssW);
  const height = Math.min(region.height, maxCssH);
  const truncated = width < region.width || height < region.height;

  const canvasW = Math.max(1, Math.round(width * dpr));
  const canvasH = Math.max(1, Math.round(height * dpr));
  const canvas = new OffscreenCanvas(canvasW, canvasH);
  const ctx = canvas.getContext("2d");

  let fixedHidden = false;
  let firstTile = true;
  try {
    // Extension UI (picker overlay, toast) must not be captured.
    await sendToTab(tabId, { type: "ac:clear-capture-ui" });

    // Element capture: hide fixed/sticky elements (except the selected
    // element and its ancestors) before the first tile, otherwise a sticky
    // header covers the top of the element once it is scrolled to the
    // viewport top. Restored in the finally block below, even on error.
    if (hideFixedExceptSelected) {
      fixedHidden = true; // set first so finally restores even if this throws
      await sendToTab(tabId, { type: "ac:hide-fixed", exceptSelected: true });
      await sleep(60); // let the repaint land before capturing
    }

    const tilesTotal =
      Math.max(1, Math.ceil(height / viewH)) *
      Math.max(1, Math.ceil(width / viewW));
    let tilesDone = 0;
    for (let ty = 0; ty < height; ty += viewH) {
      for (let tx = 0; tx < width; tx += viewW) {
        const targetX = region.x + tx;
        const targetY = region.y + ty;
        const actual = await sendToTab(tabId, {
          type: "ac:scroll-to",
          x: targetX,
          y: targetY,
        });

        // Keep fixed headers in the first frame only; hide them for the
        // rest so they don't repeat down the stitched image.
        if (!firstTile && hideFixedAfterFirst && !fixedHidden) {
          fixedHidden = true; // set first so finally restores even if this throws
          await sendToTab(tabId, { type: "ac:hide-fixed" });
          await sleep(60); // let the repaint land before capturing
        }

        const bitmap = await dataUrlToBitmap(await captureVisibleTab(tabId));

        // Where this tile sits inside the captured viewport frame. Near the
        // page bottom/right the browser can't scroll as far as requested,
        // so actual scroll < target and the source offset absorbs the gap.
        const sx = Math.round((targetX - actual.scrollX) * dpr);
        const sy = Math.round((targetY - actual.scrollY) * dpr);
        const tileCssW = Math.min(viewW, width - tx);
        const tileCssH = Math.min(viewH, height - ty);
        const sw = Math.min(Math.round(tileCssW * dpr), bitmap.width - sx);
        const sh = Math.min(Math.round(tileCssH * dpr), bitmap.height - sy);
        const dx = Math.round(tx * dpr);
        const dy = Math.round(ty * dpr);
        if (sw > 0 && sh > 0 && sx >= 0 && sy >= 0) {
          ctx.drawImage(
            bitmap,
            sx,
            sy,
            sw,
            sh,
            dx,
            dy,
            Math.min(sw, canvasW - dx),
            Math.min(sh, canvasH - dy)
          );
        }
        bitmap.close();
        firstTile = false;
        tilesDone += 1;
        if (tilesTotal > 1) {
          // Best-effort progress for the popup status line; long
          // full-page captures otherwise look hung.
          chrome.runtime
            .sendMessage({
              type: "ac:capture-progress",
              done: tilesDone,
              total: tilesTotal,
            })
            .catch(() => {});
        }
      }
    }
  } finally {
    // Always put the page back the way we found it, even on failure.
    if (fixedHidden) {
      await sendToTab(tabId, { type: "ac:restore-fixed" }).catch(() => {});
    }
    await sendToTab(tabId, {
      type: "ac:scroll-to",
      x: info.scrollX,
      y: info.scrollY,
    }).catch(() => {});
  }

  const blob = await canvas.convertToBlob({ type: "image/png" });
  return {
    dataUrl: await blobToDataUrl(blob),
    width: canvasW,
    height: canvasH,
    truncated,
    // CSS-px dimensions for honest truncation messages at any DPR (the
    // 16000 cap is device px, so at DPR 2 the CSS cut is 8000).
    cssWidth: Math.round(width),
    cssHeight: Math.round(height),
    originalCssWidth: Math.round(region.width),
    originalCssHeight: Math.round(region.height),
    devicePixelRatio: dpr,
  };
}

// ------------------------------------------------------------------ handlers
async function handleCaptureVisible({ tabId }) {
  await assertTabCapturable(tabId);
  const dataUrl = await captureVisibleTab(tabId);
  const filename = await downloadPng(dataUrl, "visible");
  // dataUrl also goes back to the popup, which owns the clipboard
  // (service workers have no DOM clipboard access).
  return { dataUrl, filename };
}

async function handleCaptureFullPage({ tabId }) {
  await assertTabCapturable(tabId);
  await ensureContentScript(tabId);
  const info = await sendToTab(tabId, { type: "ac:get-page-info" });
  const result = await captureDocumentRegion(
    tabId,
    { x: 0, y: 0, width: info.docWidth, height: info.docHeight },
    { hideFixedAfterFirst: true }
  );
  const filename = await downloadPng(result.dataUrl, "fullpage");
  return {
    filename,
    width: result.width,
    height: result.height,
    truncated: result.truncated,
    cssWidth: result.cssWidth,
    cssHeight: result.cssHeight,
    originalCssWidth: result.originalCssWidth,
    originalCssHeight: result.originalCssHeight,
    devicePixelRatio: result.devicePixelRatio,
  };
}

async function handleStartPicker({ tabId }) {
  await assertTabCapturable(tabId);
  await ensureContentScript(tabId);
  await sendToTab(tabId, { type: "ac:start-picker" });
  return {};
}

async function handleExtractText({ tabId }) {
  await assertTabCapturable(tabId);
  await ensureContentScript(tabId);
  const res = await sendToTab(tabId, { type: "ac:extract-text" });
  return {
    text: res.text,
    title: res.title,
    url: res.url,
    charCount: res.charCount,
    truncated: res.truncated,
    fromSelection: res.fromSelection,
  };
}

// Sent by the content script after the user clicks an element. The popup is
// already closed by then, so feedback is an in-page toast + toolbar badge.
async function handleElementSelected(msg, sender) {
  const tabId = sender?.tab?.id;
  if (!tabId || !msg.rect) throw new Error("Missing element rectangle.");
  try {
    await assertTabCapturable(tabId);
    const result = await captureDocumentRegion(tabId, msg.rect, {
      // Hide fixed/sticky overlays (sticky headers etc.) for the whole
      // capture, except the selected element and its ancestors — the
      // picked element may itself be fixed, but a header must not cover
      // its top once it is scrolled to the viewport top.
      hideFixedAfterFirst: false,
      hideFixedExceptSelected: true,
    });
    const filename = await downloadPng(result.dataUrl, "element");
    await setBadge(true, tabId);
    await sendToTab(tabId, {
      type: "ac:toast",
      message:
        `BugPacket: saved ${filename}` +
        (result.truncated
          ? ` (captured first ${result.cssHeight.toLocaleString()} of ` +
            `${result.originalCssHeight.toLocaleString()} CSS px height — truncated)`
          : ""),
      ok: true,
    }).catch(() => {});
    return {
      filename,
      truncated: result.truncated,
      cssHeight: result.cssHeight,
      originalCssHeight: result.originalCssHeight,
    };
  } catch (err) {
    await setBadge(false, tabId);
    await sendToTab(tabId, {
      type: "ac:toast",
      message: `BugPacket: ${friendlyError(err)}`,
      ok: false,
    }).catch(() => {});
    throw err;
  }
}

// ------------------------------------------------------------ evidence mode
// Evidence mode records console + network + step activity in the page
// (MAIN world hook, evidence-hook.js) so a bug can be exported as a
// reproducible bundle. No `debugger` permission and no host permissions:
// injection rides the activeTab grant. Trade-offs, stated in the UI:
// only activity after enabling is captured, bodies/headers/values are
// never recorded, and cross-origin iframes can't be recorded inside.
//
// Recording survives reloads and full navigations: a per-tab session
// (buffers included) persists in chrome.storage.session, the hook pings
// (content-free) as entries land and this worker probes/merges the
// buffers, and the hook is re-armed on the new document. While any
// session is on, dynamically-registered document_start scripts — an
// isolated-world gate (evidence-gate.js) plus the MAIN-world hook,
// scoped to the recording tabs' origins — install before page scripts
// run, so load-time errors are captured. The hook starts dormant and
// buffers NOTHING until the gate confirms with this worker that this
// exact tab has a session and activates it with a per-session nonce;
// in any other tab it self-restores without recording. Without host
// permissions the registration also only injects into tabs carrying an
// activeTab grant for the origin. If a cross-origin navigation revokes
// the grant, the session stays on but paused (amber badge, popup
// explanation, timeline gap marker on resume) and re-arms the next
// time the user opens the popup on that tab. The registration is
// removed when the last session ends.
const evidenceSessions = new Map(); // tabId -> session
let pendingEditorImage = null; // {dataUrl, sourceTabId, capturedAt}
let pendingBundleScreenshot = null; // edited image from the editor
const EVIDENCE_SESSIONS_KEY = "acEvidenceSessions";
const FEEDBACK_PROMPT_KEY = "bugpacketFeedbackPromptAt";
const FEEDBACK_PROMPT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

let evidenceSessionsLoaded = null;
function loadEvidenceSessions() {
  if (!evidenceSessionsLoaded) {
    evidenceSessionsLoaded = (async () => {
      try {
        const stored = await chrome.storage.session.get([
          EVIDENCE_SESSIONS_KEY,
          "acEvidenceTabs", // legacy v0.5 shape: bare tab ids
        ]);
        const sessions = stored?.[EVIDENCE_SESSIONS_KEY] || {};
        for (const [tabId, raw] of Object.entries(sessions)) {
          const id = Number(tabId);
          if (!Number.isInteger(id) || !raw) continue;
          evidenceSessions.set(id, normalizeSession(id, raw));
        }
        for (const id of stored?.acEvidenceTabs || []) {
          if (Number.isInteger(id) && !evidenceSessions.has(id)) {
            evidenceSessions.set(id, normalizeSession(id, {}));
          }
        }
      } catch {
        /* session storage is best-effort; in-memory state still works */
      }
      for (const tabId of evidenceSessions.keys()) {
        updateRecordingBadge(tabId).catch(() => {});
      }
      syncDocumentStartHook().catch(() => {});
    })();
  }
  return evidenceSessionsLoaded;
}

const DOC_START_HOOK_ID = "bugpacket-evidence-hook";
const DOC_START_GATE_ID = "bugpacket-evidence-gate";

// Match patterns scoped to the origins of tabs with live sessions, so
// the document_start scripts aren't even offered to unrelated origins.
// (The gate still verifies the exact tab before anything buffers.)
function sessionOriginPatterns() {
  const patterns = new Set();
  for (const session of evidenceSessions.values()) {
    try {
      const u = new URL(session.lastUrl || "");
      if (u.protocol === "http:" || u.protocol === "https:") {
        patterns.add(`${u.origin}/*`);
      }
    } catch {
      /* no usable origin yet */
    }
  }
  return [...patterns];
}

async function syncDocumentStartHook() {
  try {
    const patterns = sessionOriginPatterns();
    if (evidenceSessions.size > 0 && patterns.length) {
      const scripts = [
        {
          id: DOC_START_GATE_ID,
          matches: patterns,
          js: ["evidence-gate.js"],
          runAt: "document_start",
          world: "ISOLATED",
          allFrames: true,
          persistAcrossSessions: false,
        },
        {
          id: DOC_START_HOOK_ID,
          matches: patterns,
          js: ["evidence-hook.js"],
          runAt: "document_start",
          world: "MAIN",
          allFrames: true,
          persistAcrossSessions: false,
        },
      ];
      const existing = await chrome.scripting
        .getRegisteredContentScripts({ ids: [DOC_START_GATE_ID, DOC_START_HOOK_ID] })
        .catch(() => []);
      const existingIds = new Set(existing.map((s) => s.id));
      const toRegister = scripts.filter((s) => !existingIds.has(s.id));
      const toUpdate = scripts.filter((s) => existingIds.has(s.id));
      if (toRegister.length) {
        await chrome.scripting.registerContentScripts(toRegister);
      }
      if (toUpdate.length && chrome.scripting.updateContentScripts) {
        await chrome.scripting.updateContentScripts(toUpdate).catch(() => {});
      }
    } else {
      await chrome.scripting
        .unregisterContentScripts({ ids: [DOC_START_GATE_ID, DOC_START_HOOK_ID] })
        .catch(() => {});
    }
  } catch {
    /* executeScript re-arm loop remains as fallback */
  }
}

function randomToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function normalizeSession(tabId, raw) {
  const buffers = AC.mergeEvidenceBuffers(
    {
      console: raw.console || [],
      network: raw.network || [],
      steps: raw.steps || [],
    },
    null
  );
  return {
    tabId,
    sessionId:
      typeof raw.sessionId === "string" && raw.sessionId
        ? raw.sessionId
        : `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`,
    // Per-session activation nonce: issued only to the isolated-world
    // gate of a tab the worker confirms has this session. Never
    // exposed in exported evidence.
    nonce:
      typeof raw.nonce === "string" && raw.nonce.length >= 16
        ? raw.nonce
        : randomToken(),
    enabledAt: Number(raw.enabledAt) || Date.now(),
    generation: Math.max(1, Math.floor(Number(raw.generation) || 1)),
    armed: raw.armed === true,
    pausedReason: raw.pausedReason || null,
    pausedAt: Number(raw.pausedAt) || null,
    pausedOrigin: raw.pausedOrigin || null,
    navigationPending: raw.navigationPending === true,
    lastUrl: raw.lastUrl || "",
    ...buffers,
  };
}

let persistTimer = null;
function persistEvidenceSessions() {
  if (persistTimer) return;
  persistTimer = setTimeout(async () => {
    persistTimer = null;
    try {
      const out = {};
      for (const [tabId, session] of evidenceSessions) {
        out[tabId] = session;
      }
      await chrome.storage.session.set({ [EVIDENCE_SESSIONS_KEY]: out });
    } catch {
      /* quota/restart: in-memory buffers remain authoritative */
    }
  }, 250);
}

async function persistEvidenceSessionsNow() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    const out = {};
    for (const [tabId, session] of evidenceSessions) out[tabId] = session;
    await chrome.storage.session.set({ [EVIDENCE_SESSIONS_KEY]: out });
  } catch {
    /* best-effort */
  }
}

loadEvidenceSessions();

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await loadEvidenceSessions();
  if (evidenceSessions.delete(tabId)) {
    persistEvidenceSessions();
    updateRecordingBadge(tabId).catch(() => {});
    syncDocumentStartHook().catch(() => {});
  }
});

function otherRecordingTabs(tabId) {
  return [...evidenceSessions.keys()].filter((id) => id !== tabId);
}

async function toastOnTab(tabId, message, ok = true) {
  try {
    await ensureContentScript(tabId);
    await sendToTab(tabId, { type: "ac:toast", message, ok });
  } catch {
    /* page may not be injectable; badge/status still carry the signal */
  }
}

// Inject relay (isolated) + hook (MAIN) into the top frame and every
// same-origin iframe Chrome lets us reach under activeTab. Cross-origin
// frames are skipped by Chrome; their presence is reported in meta.
async function injectEvidenceHook(tabId, session, { topFrameOnly = false } = {}) {
  const attempts = topFrameOnly
    ? [{ tabId }]
    : [{ tabId, allFrames: true }, { tabId }];
  let lastError = null;
  for (const target of attempts) {
    try {
      // Seed an activated init, then install/activate the hook. If a
      // dormant document_start hook is already present, activate() it
      // in place; if the hook file wins the race it reads the seeded
      // init and starts active. The relay (content.js) is set up
      // after; entries buffer in the hook, so relay delay loses
      // nothing. injectImmediately avoids the default document_idle
      // wait, which is after load scripts ran.
      const init = {
        activated: true,
        nonce: session.nonce,
        generation: session.generation,
        enabledAt: session.enabledAt,
      };
      await chrome.scripting.executeScript({
        target,
        world: "MAIN",
        injectImmediately: true,
        func: (initArg) => {
          window.__bugpacketEvidenceInit = initArg;
          if (window.__acEvidence) {
            window.__acEvidence.activate?.(initArg);
            delete window.__bugpacketEvidenceInit;
          }
        },
        args: [init],
      });
      await chrome.scripting.executeScript({
        target,
        world: "MAIN",
        injectImmediately: true,
        files: ["evidence-hook.js"],
      });
      await chrome.scripting.executeScript({
        target,
        files: ["content.js"],
      });
      return { allFrames: target.allFrames === true };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("Could not start evidence recording on this page.");
}

async function probeEvidence(tabId) {
  // Merged probe of every reachable frame. Returns null if no hook.
  const probeFunc = () =>
    window.__acEvidence
      ? JSON.stringify({
          active: window.__acEvidence.active === true,
          enabledAt: window.__acEvidence.enabledAt,
          generation: window.__acEvidence.generation || null,
          console: window.__acEvidence.console,
          network: window.__acEvidence.network,
          steps: window.__acEvidence.steps || [],
        })
      : null;
  let results = null;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: "MAIN",
      func: probeFunc,
    });
  } catch {
    results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: probeFunc,
    });
  }
  const probes = (results || [])
    .map((r) => {
      try {
        return r?.result ? JSON.parse(r.result) : null;
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  if (!probes.length) return null;
  let merged = { console: [], network: [], steps: [] };
  for (const probe of probes) merged = AC.mergeEvidenceBuffers(merged, probe);
  return {
    active: probes.some((p) => p.active),
    enabledAt: Math.min(...probes.map((p) => p.enabledAt || Date.now())),
    generation: Math.max(...probes.map((p) => p.generation || 1)),
    frameCount: probes.length,
    ...merged,
  };
}

// When recording resumes after a pause (cross-origin navigation took
// the activeTab grant), leave an explicit gap marker in the timeline
// so the report never implies continuous coverage.
function noteRecordingResumed(session) {
  if (!session.pausedAt) return false;
  const origin = session.pausedOrigin || "another origin";
  const merged = AC.mergeEvidenceBuffers(session, {
    steps: [
      {
        id: `${session.sessionId}:pause-gap:${session.pausedAt}`,
        t: session.pausedAt,
        kind: "navigation",
        boundary: true,
        label:
          `Recording paused during navigation to ${origin} — ` +
          `logs during this period were not captured`,
      },
    ],
  });
  session.steps = merged.steps;
  session.pausedAt = null;
  session.pausedOrigin = null;
  return true;
}

function markRecordingPaused(session) {
  if (!session.pausedAt) session.pausedAt = Date.now();
  if (!session.pausedOrigin) {
    session.pausedOrigin =
      AC.reportOrigin(session.lastUrl) ||
      AC.sanitizeUrl(session.lastUrl) ||
      "another origin";
  }
}

// Probe the page and merge whatever the hooks hold into the persisted
// session (covers entries whose relay message raced a navigation).
async function syncEvidenceSession(tabId) {
  const session = evidenceSessions.get(tabId);
  if (!session) return null;
  let probe = null;
  try {
    probe = await probeEvidence(tabId);
  } catch {
    probe = null;
  }
  if (probe && probe.active) {
    const merged = AC.mergeEvidenceBuffers(session, probe);
    session.console = merged.console;
    session.network = merged.network;
    session.steps = merged.steps;
    if (probe.generation >= session.generation) {
      const wasPaused = !!session.pausedAt;
      session.armed = true;
      session.pausedReason = null;
      session.navigationPending = false;
      if (wasPaused && noteRecordingResumed(session)) {
        toastOnTab(
          tabId,
          "BugPacket: recording resumed. Logs during the pause were not captured."
        ).catch(() => {});
      }
    }
    persistEvidenceSessions();
  }
  return { session, probe };
}

async function rearmEvidence(tabId, { announce = false } = {}) {
  const session = evidenceSessions.get(tabId);
  if (!session) return false;
  try {
    // Top frame first (fastest during the reload race), then widen to
    // same-origin iframes once the top hook confirms.
    await injectEvidenceHook(tabId, session, { topFrameOnly: true });
    const { probe } = await syncEvidenceSession(tabId);
    const armed =
      !!probe && probe.active && probe.generation >= session.generation;
    session.armed = armed;
    session.pausedReason = armed
      ? null
      : "Recording is on but the page hook hasn't attached yet.";
    if (armed) {
      session.navigationPending = false;
      injectEvidenceHook(tabId, session).catch(() => {});
    } else {
      markRecordingPaused(session);
    }
    persistEvidenceSessions();
    await updateRecordingBadge(tabId);
    return armed;
  } catch (err) {
    session.armed = false;
    markRecordingPaused(session);
    session.pausedReason =
      "Recording is on but paused — BugPacket lost access to this tab " +
      `(navigation to ${session.pausedOrigin}). Logs are not being ` +
      "captured right now. Open the BugPacket popup on this tab to resume; " +
      "the gap will be marked in the report timeline.";
    persistEvidenceSessions();
    await updateRecordingBadge(tabId);
    if (announce) {
      await toastOnTab(
        tabId,
        "BugPacket: recording paused — open the BugPacket popup on this tab to resume.",
        false
      );
    }
    return false;
  }
}

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await loadEvidenceSessions();
  const session = evidenceSessions.get(tabId);
  if (!session) return;
  if (changeInfo.status === "loading") {
    if (!session.navigationPending) {
      session.navigationPending = true;
      session.generation += 1;
      session.armed = false;
      const url = changeInfo.url || tab?.url || session.lastUrl || "";
      session.lastUrl = url;
      const path = AC.reportOrigin(url) || AC.sanitizeUrl(url) || "new page";
      const merged = AC.mergeEvidenceBuffers(session, {
        steps: [
          {
            id: `${session.sessionId}:nav:${session.generation}`,
            t: Date.now(),
            kind: "navigation",
            boundary: true,
            label: `Page reloaded/navigated to ${path}`,
            url,
          },
        ],
      });
      session.steps = merged.steps;
      persistEvidenceSessions();
      // Origin may have changed; keep registration scoped correctly.
      syncDocumentStartHook().catch(() => {});
      await updateRecordingBadge(tabId);
    }
    // Race the new document's scripts: retry densely until the hook
    // confirms the new generation or ~3s pass. The generation check in
    // sync prevents the dying old document's hook from being mistaken
    // for the new one. (Without host permissions there is no
    // document-start injection, so this race is best-effort.)
    const generation = session.generation;
    (async () => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const current = evidenceSessions.get(tabId);
        if (!current || current.generation !== generation || current.armed) return;
        await rearmEvidence(tabId).catch(() => false);
        const after = evidenceSessions.get(tabId);
        if (!after || after.armed) return;
        await sleep(40);
      }
    })().catch(() => {});
  } else if (changeInfo.status === "complete") {
    if (tab?.url) session.lastUrl = tab.url;
    const armed = session.armed || (await rearmEvidence(tabId));
    if (!armed) {
      await toastOnTab(
        tabId,
        "BugPacket: recording paused — open the BugPacket popup on this tab to resume.",
        false
      );
    }
  } else if (changeInfo.url) {
    session.lastUrl = changeInfo.url; // SPA route change; hook records it
    persistEvidenceSessions();
  }
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  await loadEvidenceSessions();
  if (evidenceSessions.has(tabId)) updateRecordingBadge(tabId).catch(() => {});
});

// Document_start gate query: the isolated-world gate asks whether
// THIS tab (sender.tab, set by Chrome — not spoofable by page script)
// has an evidence session. Only then is the activation nonce issued.
// Any other tab gets {active:false} and its dormant hook buffers
// nothing and self-restores.
async function handleEvidenceGateQuery(msg, sender) {
  const tabId = sender?.tab?.id;
  if (!Number.isInteger(tabId)) return { active: false };
  await loadEvidenceSessions();
  const session = evidenceSessions.get(tabId);
  if (!session) return { active: false };
  return {
    active: true,
    nonce: session.nonce,
    generation: session.generation,
    enabledAt: session.enabledAt,
  };
}

// Content-free ping from the gate/content relay: new entries landed in
// the hook buffers. Probe + merge + persist immediately, coalescing
// bursts so a reload right after an error doesn't lose it. Tabs
// without a session are ignored, so spoofed pings do nothing.
const pingProbeState = new Map(); // tabId -> {running, dirty}
async function handleEvidencePing(msg, sender) {
  const tabId = sender?.tab?.id;
  if (!Number.isInteger(tabId)) return {};
  await loadEvidenceSessions();
  if (!evidenceSessions.has(tabId)) return {};
  let state = pingProbeState.get(tabId);
  if (!state) {
    state = { running: false, dirty: false };
    pingProbeState.set(tabId, state);
  }
  if (state.running) {
    state.dirty = true;
    return {};
  }
  state.running = true;
  try {
    do {
      state.dirty = false;
      await syncEvidenceSession(tabId).catch(() => {});
    } while (state.dirty);
  } finally {
    state.running = false;
  }
  return {};
}

async function collectPageMeta(tabId) {
  const tab = await chrome.tabs.get(tabId);
  let page = {};
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const connection = navigator.connection || null;
        const uaData = navigator.userAgentData || null;
        let iframeCount = 0;
        let sameOriginIframeCount = 0;
        try {
          const frames = document.querySelectorAll("iframe");
          iframeCount = frames.length;
          for (const frame of frames) {
            try {
              if (frame.contentDocument) sameOriginIframeCount += 1;
            } catch {
              /* cross-origin */
            }
          }
        } catch {
          /* best-effort */
        }
        return {
          title: document.title,
          url: location.href,
          userAgent: navigator.userAgent,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio || 1,
          iframeCount,
          sameOriginIframeCount,
          crossOriginIframeCount: Math.max(0, iframeCount - sameOriginIframeCount),
          environment: {
            userAgent: navigator.userAgent,
            userAgentData: uaData
              ? {
                  brands: uaData.brands || [],
                  mobile: !!uaData.mobile,
                  platform: uaData.platform || "",
                }
              : null,
            platform: navigator.platform || "",
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "",
            language: navigator.language || "",
            languages: navigator.languages || [],
            screen: {
              width: window.screen?.width || 0,
              height: window.screen?.height || 0,
            },
            availableScreen: {
              width: window.screen?.availWidth || 0,
              height: window.screen?.availHeight || 0,
            },
            viewport: { width: window.innerWidth, height: window.innerHeight },
            devicePixelRatio: window.devicePixelRatio || 1,
            connection: connection
              ? {
                  effectiveType: connection.effectiveType || "",
                  downlink: connection.downlink || null,
                  rtt: connection.rtt ?? null,
                  saveData: !!connection.saveData,
                }
              : null,
          },
        };
      },
    });
    page = results?.[0]?.result || {};
  } catch {
    /* fall back to tab metadata below */
  }
  const viewport =
    page.innerWidth && page.innerHeight
      ? { width: page.innerWidth, height: page.innerHeight }
      : null;
  const environment = AC.normalizeEnvironment(page.environment, {
    userAgent: page.userAgent || navigator.userAgent,
    viewport,
    devicePixelRatio: page.devicePixelRatio || null,
  });
  return {
    title: page.title || tab.title || "(untitled)",
    url: AC.sanitizeUrl(page.url || tab.url || ""),
    userAgent: environment.userAgent,
    viewport: environment.viewport,
    devicePixelRatio: environment.devicePixelRatio,
    environment,
    iframeCount: page.iframeCount || 0,
    sameOriginIframeCount: page.sameOriginIframeCount || 0,
    crossOriginIframeCount: page.crossOriginIframeCount || 0,
  };
}

async function loadReportDraft(tabId) {
  try {
    const key = `acReportDraft:${tabId}`;
    const stored = await chrome.storage.session.get(key);
    return AC.normalizeReportDraft(stored?.[key]);
  } catch {
    return AC.normalizeReportDraft(null);
  }
}

async function clearReportDraft(tabId) {
  try {
    await chrome.storage.session.remove(`acReportDraft:${tabId}`);
  } catch {
    /* best-effort */
  }
  return true;
}

async function handleClearReportDraft({ tabId }) {
  await clearReportDraft(tabId);
  return { draftCleared: true };
}

// After a report is filed (bundle/tracker/Markdown), occasionally invite
// feedback in the popup status area — at most once a week, dismissible,
// never modal. Returns true when the prompt should show this time.
async function feedbackPromptDue() {
  try {
    const stored = await chrome.storage.local.get(FEEDBACK_PROMPT_KEY);
    const last = Number(stored?.[FEEDBACK_PROMPT_KEY]) || 0;
    if (Date.now() - last < FEEDBACK_PROMPT_INTERVAL_MS) return false;
    await chrome.storage.local.set({ [FEEDBACK_PROMPT_KEY]: Date.now() });
    return true;
  } catch {
    return false;
  }
}

// Popup confirms an advanced filing completed: counts it via the
// one-time token (basic filings carry no token), clears the draft
// starts clean, and decides the weekly feedback prompt.
async function handleCompleteReportFiling({ tabId, action, reportUseToken }) {
  let usage = null;
  if (reportUseToken) {
    const pending = pendingReportUses.get(reportUseToken);
    pendingReportUses.delete(reportUseToken);
    if (
      pending &&
      pending.tabId === tabId &&
      Date.now() - pending.createdAt <= REPORT_USE_TOKEN_TTL_MS
    ) {
      const current = await readFreeUsage();
      const next = LIC.incrementFreeUsage(current, Date.now());
      await chrome.storage.local
        .set({ [LIC.FREE_USAGE_KEY]: next })
        .catch(() => {});
    }
  }
  await clearReportDraft(tabId);
  const state = await getLicenseState();
  usage = await freeAllowance(state);
  return {
    draftCleared: true,
    action: action || null,
    usage,
    feedbackPrompt: await feedbackPromptDue(),
  };
}

async function evidenceStatusPayload(tabId) {
  await loadEvidenceSessions();
  const session = evidenceSessions.get(tabId);
  const state = await getLicenseState();
  const others = otherRecordingTabs(tabId);
  return {
    enabled: !!session,
    armed: !!session?.armed,
    pausedReason: session?.pausedReason || null,
    pausedAt: session?.pausedAt || null,
    pausedOrigin: session?.pausedOrigin || null,
    enabledAt: session?.enabledAt || null,
    consoleCount: session?.console.length || 0,
    networkCount: session?.network.length || 0,
    stepCount: session?.steps.length || 0,
    otherRecordingTabs: others,
    recordingOnAnotherTab: others.length > 0,
    usage: await freeAllowance(state),
  };
}

async function handleEvidenceStatus({ tabId }) {
  await assertTabCapturable(tabId);
  await loadEvidenceSessions();
  const session = evidenceSessions.get(tabId);
  if (session) {
    // Opening the popup is a user invocation (fresh activeTab grant):
    // resume a paused session and merge the latest hook buffers.
    if (!session.armed) await rearmEvidence(tabId);
    else await syncEvidenceSession(tabId);
  }
  return evidenceStatusPayload(tabId);
}

async function handleEvidenceToggle({ tabId, enable }) {
  await loadEvidenceSessions();
  if (enable) {
    // Evidence mode is part of free unlimited captures; turning it
    // on is never gated or counted.
    const tab = await assertTabCapturable(tabId);
    let session = evidenceSessions.get(tabId);
    if (!session) {
      session = normalizeSession(tabId, {
        enabledAt: Date.now(),
        generation: 1,
        lastUrl: tab.url || "",
      });
      evidenceSessions.set(tabId, session);
    }
    try {
      await injectEvidenceHook(tabId, session);
    } catch (err) {
      evidenceSessions.delete(tabId);
      await persistEvidenceSessionsNow();
      // Resync registration + badge so a failed toggle never leaves a
      // stale document_start hook or REC badge behind.
      await syncDocumentStartHook().catch(() => {});
      await updateRecordingBadge(tabId).catch(() => {});
      throw err;
    }
    session.armed = true;
    session.pausedReason = null;
    session.pausedAt = null;
    session.pausedOrigin = null;
    session.navigationPending = false;
    await syncDocumentStartHook();
    await syncEvidenceSession(tabId);
    await persistEvidenceSessionsNow();
    await updateRecordingBadge(tabId);
    await toastOnTab(
      tabId,
      "BugPacket: recording console, network & steps. Reloads keep recording; values are never recorded."
    );
  } else {
    const session = evidenceSessions.get(tabId);
    if (session) await syncEvidenceSession(tabId).catch(() => {});
    await chrome.scripting
      .executeScript({
        target: { tabId, allFrames: true },
        world: "MAIN",
        func: () => window.__acEvidence?.restore?.() ?? false,
      })
      .catch(() =>
        chrome.scripting
          .executeScript({
            target: { tabId },
            world: "MAIN",
            func: () => window.__acEvidence?.restore?.() ?? false,
          })
          .catch(() => {})
      );
    evidenceSessions.delete(tabId);
    await persistEvidenceSessionsNow();
    await syncDocumentStartHook();
    await updateRecordingBadge(tabId);
    await toastOnTab(tabId, "BugPacket: recording stopped.");
  }
  return {
    enabled: !!enable,
    armed: !!evidenceSessions.get(tabId)?.armed,
    ...(await evidenceStatusPayload(tabId)),
  };
}

async function collectEvidence(tabId) {
  await loadEvidenceSessions();
  let session = evidenceSessions.get(tabId);
  if (session && !session.armed) {
    // Export-time invocation also carries an activeTab grant.
    await rearmEvidence(tabId).catch(() => false);
    session = evidenceSessions.get(tabId);
  }
  if (session) await syncEvidenceSession(tabId).catch(() => {});
  const [meta, draft, accessibility, visualDiff, pageChecks] = await Promise.all([
    collectPageMeta(tabId),
    loadReportDraft(tabId),
    loadAccessibilityResult(tabId),
    loadVisualDiffResult(tabId),
    loadPageChecks(tabId),
  ]);
  const others = otherRecordingTabs(tabId);
  return {
    meta: {
      ...meta,
      report: draft.report,
      draftOrigin: draft.origin,
      capturedAt: Date.now(),
      evidenceEnabled: !!session,
      evidenceArmed: !!session?.armed,
      evidenceEnabledAt: session?.enabledAt || null,
      otherRecordingTabs: others,
      recordingOnAnotherTab: others.length > 0,
      // Only attach a check run on this same page, never a stale one
      // from before a navigation.
      accessibility:
        accessibility && accessibility.url === meta.url ? accessibility : null,
      // Same rule: only a compare whose after-image is this page.
      visualDiff:
        visualDiff && visualDiff.afterUrl === meta.url ? visualDiff : null,
      pageChecks:
        pageChecks && pageChecks.url === meta.url ? pageChecks : null,
    },
    logs: {
      console: session?.console || [],
      network: session?.network || [],
      steps: AC.normalizeSteps(session?.steps),
    },
  };
}

function otherTabWarning(meta) {
  return meta.recordingOnAnotherTab
    ? "Note: evidence recording is on in another tab, not this one — " +
        "this report has no logs from that tab."
    : null;
}

async function prepareReportMarkdown(tabId, { forShareLink = false, forceAdvanced = false } = {}) {
  await assertTabCapturable(tabId);
  const state = await getLicenseState();
  const { meta, logs } = await collectEvidence(tabId);
  // Empty-report guard: with evidence off (or on but nothing captured)
  // and an empty report form, there is nothing meaningful to file —
  // copying the bare page header must not consume the free monthly
  // allowance. Checked before the allowance so an at-cap user still
  // gets guidance instead of the upgrade panel.
  const interactionSteps = logs.steps.filter((s) =>
    ["click", "submit", "focus", "typing", "change"].includes(s.kind)
  ).length;
  const hasEvidence =
    meta.evidenceEnabled &&
    (logs.console.length > 0 || logs.network.length > 0 || interactionSteps > 0);
  const hasScreenshot = pendingBundleScreenshot?.sourceTabId === tabId;
  if (
    !hasEvidence &&
    !AC.hasReportContent(meta.report) &&
    !hasScreenshot &&
    !meta.accessibility &&
    !meta.visualDiff &&
    !meta.pageChecks
  ) {
    return {
      empty: true,
      guidance:
        "Nothing to copy yet — turn on Evidence mode and reproduce the " +
        "bug, or fill in the report first. Basic copies are unlimited; " +
        "empty advanced reports don't count either.",
      evidenceEnabled: meta.evidenceEnabled,
      usage: await freeAllowance(state),
    };
  }
  const advanced = forceAdvanced || forShareLink || hasAdvancedSections(meta);
  // Basic report: never assert the advanced cap. Advanced report:
  // assert before generating so an at-cap user gets the upgrade panel
  // instead of a report they cannot file.
  const allowance = advanced
    ? await assertAdvancedAvailable(state)
    : await freeAllowance(state);
  // Screenshot line only when an editor-prepared screenshot actually
  // exists for this tab; otherwise the Markdown must not reference a
  // bundle/screenshot that was never made.
  if (pendingBundleScreenshot?.sourceTabId === tabId) {
    meta.screenshotNote = forShareLink
      ? "annotated screenshot prepared in BugPacket — screenshots are not " +
        "included in share links; export the evidence bundle to include it"
      : "annotated screenshot prepared in BugPacket — attach it, or export " +
        "the evidence bundle to include it";
    meta.hasScreenshot = true;
  }
  const markdown = AC.buildMarkdown(meta, logs);
  return { meta, logs, markdown, allowance, advanced, warning: otherTabWarning(meta) };
}

async function handleCopyMarkdown({ tabId }) {
  const prepared = await prepareReportMarkdown(tabId);
  if (prepared.empty) return prepared;
  const { meta, logs, markdown, allowance, advanced } = prepared;
  // A connected bridge push is AI-agent handoff (advanced). Basic copy
  // itself is unlimited: at the advanced cap we skip the push instead
  // of blocking the copy. When the push succeeds on a basic report,
  // that filing counts as one advanced report.
  let agentPush = { sent: false, reason: "advanced cap reached" };
  if (advanced || allowance.allowed) {
    agentPush = await globalThis.ACBridge.trySendEvidence(
      AC.buildAgentPackage({ meta, logs, markdown, source: "copy-markdown" })
    );
  }
  const countsAsAdvanced = advanced || agentPush.sent;
  return {
    markdown,
    agentPush,
    advanced: countsAsAdvanced,
    stepCount: logs.steps.length,
    evidenceEnabled: meta.evidenceEnabled,
    warning: prepared.warning,
    usage: allowance,
    // Counted only when the popup confirms the clipboard copy.
    reportUseToken:
      countsAsAdvanced && !allowance.unlimited
        ? issueReportUseToken(tabId)
        : null,
  };
}

// Share link: advanced sharing (empty = no count; counted only after
// the popup confirms the link was copied, so a too-large report that
// fails never counts). The
// link itself is built in the popup from this Markdown — nothing is
// uploaded and the agent bridge is not pushed to.
async function handleShareReport({ tabId }) {
  const prepared = await prepareReportMarkdown(tabId, { forShareLink: true });
  if (prepared.empty) return prepared;
  const { meta, markdown, allowance } = prepared;
  return {
    markdown,
    title: meta.report?.title || meta.title || "BugPacket report",
    sourceUrl: meta.url || "",
    evidenceEnabled: meta.evidenceEnabled,
    warning: prepared.warning,
    usage: allowance,
    reportUseToken: allowance.unlimited ? null : issueReportUseToken(tabId),
  };
}

// HTML report: advanced sharing, counted only after the popup
// confirms the download was triggered.
async function handleHtmlReport({ tabId }) {
  const prepared = await prepareReportMarkdown(tabId, { forceAdvanced: true });
  if (prepared.empty) return prepared;
  const { meta, markdown, allowance } = prepared;
  return {
    markdown,
    title: meta.report?.title || meta.title || "BugPacket report",
    sourceUrl: meta.url || "",
    evidenceEnabled: meta.evidenceEnabled,
    warning: prepared.warning,
    usage: allowance,
    advanced: true,
    reportUseToken: allowance.unlimited ? null : issueReportUseToken(tabId),
  };
}

async function handlePrepareTrackerIssue({ tabId, tracker, settings }) {
  await assertTabCapturable(tabId);
  const state = await getLicenseState();
  const allowance = await assertAdvancedAvailable(state);
  const { meta, logs } = await collectEvidence(tabId);
  meta.hasScreenshot = pendingBundleScreenshot?.sourceTabId === tabId;
  if (meta.hasScreenshot) {
    meta.screenshotNote = "annotated screenshot prepared in BugPacket — attach it manually";
  }
  const issue = AC.buildTrackerIssue({ tracker, settings, meta, logs });
  const warnings = [issue.warning, otherTabWarning(meta)].filter(Boolean);
  return {
    ...issue,
    warning: warnings.join(" ") || null,
    usage: allowance,
    advanced: true,
    reportUseToken: allowance.unlimited ? null : issueReportUseToken(tabId),
  };
}

function dataUrlToBytes(dataUrl) {
  const base64 = dataUrl.split(",")[1] || "";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function handleExportBundle({ tabId }) {
  await assertTabCapturable(tabId);
  const state = await getLicenseState();
  const allowance = await assertAdvancedAvailable(state);
  const { meta, logs } = await collectEvidence(tabId);

  // Screenshot: prefer an edited image prepared in the editor for this
  // tab; otherwise capture the visible area fresh.
  let screenshotDataUrl;
  let screenshotSource;
  if (pendingBundleScreenshot?.sourceTabId === tabId) {
    screenshotDataUrl = pendingBundleScreenshot.dataUrl;
    screenshotSource = "edited in editor";
    meta.screenshotNote =
      `screenshot.png (annotated/redacted in editor, captured ` +
      `${AC.formatTime(pendingBundleScreenshot.capturedAt)})`;
    pendingBundleScreenshot = null; // don't reuse a stale screenshot
  } else {
    screenshotDataUrl = await captureVisibleTab(tabId);
    screenshotSource = "fresh capture";
    meta.screenshotNote = "screenshot.png (visible area at export time)";
  }

  const encoder = new TextEncoder();
  const evidenceJson = {
    product: "BugPacket — evidence bundle",
    version: 1,
    capturedAt: new Date(meta.capturedAt).toISOString(),
    page: {
      title: meta.title,
      url: meta.url,
      userAgent: meta.userAgent,
      viewport: meta.viewport,
      devicePixelRatio: meta.devicePixelRatio,
    },
    report: meta.report,
    environment: meta.environment,
    evidenceMode: {
      enabled: meta.evidenceEnabled,
      armed: meta.evidenceArmed,
      enabledAt: meta.evidenceEnabledAt
        ? new Date(meta.evidenceEnabledAt).toISOString()
        : null,
      iframes: {
        total: meta.iframeCount || 0,
        sameOrigin: meta.sameOriginIframeCount || 0,
        crossOrigin: meta.crossOriginIframeCount || 0,
      },
      note: "Console/network entries and recorded steps cover the period after evidence mode was enabled, including across reloads/navigations (marked in the step trail) and inside same-origin iframes. Cross-origin iframe internals can't be recorded. Request/response bodies, headers, and typed input values are never recorded; sensitive query values are stripped.",
    },
    screenshot: { file: "screenshot.png", source: screenshotSource },
    accessibility: meta.accessibility || null,
    visualDiff: meta.visualDiff || null,
    pageChecks: meta.pageChecks || null,
    console: logs.console,
    network: logs.network,
    steps: logs.steps,
  };

  const zipFiles = [
    { name: "screenshot.png", data: dataUrlToBytes(screenshotDataUrl) },
    { name: "evidence.md", data: encoder.encode(AC.buildMarkdown(meta, logs)) },
    {
      name: "evidence.json",
      data: encoder.encode(JSON.stringify(evidenceJson, null, 2) + "\n"),
    },
    { name: "console.txt", data: encoder.encode(AC.formatConsoleText(logs.console)) },
    { name: "network.txt", data: encoder.encode(AC.formatNetworkText(logs.network)) },
    {
      name: "steps.txt",
      data: encoder.encode(AC.formatStepsText(logs.steps, meta.evidenceEnabledAt)),
    },
  ];
  if (meta.accessibility) {
    zipFiles.push(
      {
        name: "accessibility.md",
        data: encoder.encode(meta.accessibility.markdown),
      },
      {
        name: "accessibility.json",
        data: encoder.encode(
          JSON.stringify(meta.accessibility, null, 2) + "\n"
        ),
      }
    );
  }
  if (meta.visualDiff) {
    zipFiles.push(
      {
        name: "visual-diff.md",
        data: encoder.encode(meta.visualDiff.markdown),
      },
      {
        name: "visual-diff.json",
        data: encoder.encode(JSON.stringify(meta.visualDiff, null, 2) + "\n"),
      }
    );
    // Before/after/diff images live in worker memory (too large for
    // session storage x3); include them when still present.
    if (pendingVisualDiffImages?.tabId === tabId &&
        pendingVisualDiffImages.afterAt === meta.visualDiff.afterAt) {
      zipFiles.push(
        { name: "visual-before.png", data: dataUrlToBytes(pendingVisualDiffImages.beforeDataUrl) },
        { name: "visual-after.png", data: dataUrlToBytes(pendingVisualDiffImages.afterDataUrl) },
        { name: "visual-diff.png", data: dataUrlToBytes(pendingVisualDiffImages.diffDataUrl) }
      );
    }
  }
  if (meta.pageChecks) {
    zipFiles.push(
      { name: "page-checks.md", data: encoder.encode(meta.pageChecks.markdown) },
      { name: "page-checks.json", data: encoder.encode(JSON.stringify(meta.pageChecks, null, 2) + "\n") }
    );
  }
  const zipBytes = AC.createZip(zipFiles);

  const filename = downloadFilename("evidence", "zip");
  const blob = new Blob([zipBytes], { type: "application/zip" });
  await chrome.downloads.download({
    url: await blobToDataUrl(blob),
    filename,
    saveAs: false,
  });
  const agentPush = await globalThis.ACBridge.trySendEvidence(
    AC.buildAgentPackage({
      meta,
      logs,
      markdown: AC.buildMarkdown(meta, logs),
      screenshotDataUrl,
      source: "export-bundle",
    })
  );
  // Successful advanced filing: count once (the bridge push above is
  // part of this same filing, not a second advanced report).
  const usage = await countAdvancedUse(state, allowance);
  // Filing a bundle clears the draft so the next bug starts clean.
  await clearReportDraft(tabId);
  return {
    filename,
    consoleCount: logs.console.length,
    networkCount: logs.network.length,
    stepCount: logs.steps.length,
    evidenceEnabled: meta.evidenceEnabled,
    screenshotSource,
    agentPush,
    usage,
    advanced: true,
    draftCleared: true,
    warning: otherTabWarning(meta),
    feedbackPrompt: await feedbackPromptDue(),
  };
}


// ------------------------------------------------------- local MCP bridge
async function handleBridgeStatus() {
  await globalThis.ACBridge.loadSettings();
  return globalThis.ACBridge.status();
}

async function handleBridgeConnect({ port, token }) {
  // Connecting is free; only explicit sends count toward the cap.
  return globalThis.ACBridge.connectWithSettings({ port, token });
}

async function handleBridgeDisconnect() {
  return globalThis.ACBridge.disconnect();
}

// Explicit "Send to agent": collect evidence + fresh (or editor-prepared)
// screenshot and push the package to the local bridge for MCP retrieval.
async function handleSendToAgent({ tabId }) {
  await assertTabCapturable(tabId);
  const state = await getLicenseState();
  const { meta, logs } = await collectEvidence(tabId);
  // Empty-report guard (same as handleCopyMarkdown): nothing captured
  // and an empty form must not consume the free monthly allowance.
  const interactionSteps = logs.steps.filter((s) =>
    ["click", "submit", "focus", "typing", "change"].includes(s.kind)
  ).length;
  const hasEvidence =
    meta.evidenceEnabled &&
    (logs.console.length > 0 || logs.network.length > 0 || interactionSteps > 0);
  const hasScreenshot = pendingBundleScreenshot?.sourceTabId === tabId;
  if (
    !hasEvidence &&
    !AC.hasReportContent(meta.report) &&
    !hasScreenshot &&
    !meta.accessibility &&
    !meta.visualDiff &&
    !meta.pageChecks
  ) {
    return {
      empty: true,
      guidance:
        "Nothing to send yet — turn on Evidence mode and reproduce the " +
        "bug, or fill in the report first. Empty sends don't count " +
        "against your free advanced reports.",
      evidenceEnabled: meta.evidenceEnabled,
      usage: await freeAllowance(state),
    };
  }
  const allowance = await assertAdvancedAvailable(state);
  let screenshotDataUrl;
  if (pendingBundleScreenshot?.sourceTabId === tabId) {
    screenshotDataUrl = pendingBundleScreenshot.dataUrl;
    meta.screenshotNote = "screenshot attached to the agent package (annotated/redacted in editor)";
  } else {
    screenshotDataUrl = await captureVisibleTab(tabId);
    meta.screenshotNote = "screenshot attached to the agent package (visible area)";
  }
  const pkg = AC.buildAgentPackage({
    meta,
    logs,
    markdown: AC.buildMarkdown(meta, logs),
    screenshotDataUrl,
    source: "send-to-agent",
  });
  await globalThis.ACBridge.sendEvidence(pkg);
  // Explicit send succeeded = one advanced report.
  const usage = await countAdvancedUse(state, allowance);
  return {
    usage,
    consoleCount: logs.console.length,
    networkCount: logs.network.length,
    stepCount: logs.steps.length,
    evidenceEnabled: meta.evidenceEnabled,
    screenshotIncluded: !!pkg.screenshot,
    screenshotOmittedReason: pkg.screenshotOmittedReason,
    warning: otherTabWarning(meta),
  };
}


// ------------------------------------------------------- accessibility check
// Single-page automated check with bundled axe-core (vendor/axe.min.js,
// MPL-2.0). Injected only on the user's click via activeTab+scripting;
// no new permissions and nothing leaves the machine. The result is kept
// per-tab in session storage so Copy report / bundle / agent send on the
// same page include it in the evidence packet.
async function loadAccessibilityResult(tabId) {
  try {
    const key = `acAccessibility:${tabId}`;
    const stored = await chrome.storage.session.get(key);
    return stored?.[key] || null;
  } catch {
    return null;
  }
}

async function handleAccessibilityCheck({ tabId }) {
  await assertTabCapturable(tabId);
  const state = await getLicenseState();
  const allowance = await assertAdvancedAvailable(state);
  const meta = await collectPageMeta(tabId);
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["vendor/axe.min.js"],
    });
  } catch {
    throw new Error(
      "Couldn't inject the accessibility checker on this page (the site " +
        "may block extension scripts). Try reloading the tab, then run it again."
    );
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: async () => {
      if (!globalThis.axe) throw new Error("axe-core did not load");
      return globalThis.axe.run(document, {
        runOnly: {
          type: "tag",
          values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"],
        },
        resultTypes: ["violations", "incomplete", "passes"],
      });
    },
  });
  const raw = results?.[0]?.result;
  if (!raw) throw new Error("Accessibility check returned no result.");
  const result = A11Y.normalizeAxeResults(raw, {
    url: meta.url,
    title: meta.title,
    viewport: meta.viewport,
    capturedAt: Date.now(),
  });
  result.markdown = A11Y.buildAccessibilityMarkdown(result);

  // Highlight violation elements, capture, then always remove highlights.
  const targets = result.violations.flatMap((v) =>
    v.nodes.map((n) => n.target)
  );
  let screenshotFilename = null;
  if (targets.length) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: (selectors) => {
          const style = document.createElement("style");
          style.id = "bugpacket-a11y-highlight";
          style.textContent =
            ".bugpacket-a11y-flag{outline:3px solid #d92d20 !important;" +
            "outline-offset:2px !important;}";
          document.documentElement.appendChild(style);
          for (const sel of selectors) {
            try {
              document
                .querySelector(sel)
                ?.classList.add("bugpacket-a11y-flag");
            } catch {
              /* selector from another frame/shadow root */
            }
          }
        },
        args: [targets],
      });
      const dataUrl = await captureVisibleTab(tabId);
      screenshotFilename = await downloadPng(dataUrl, "accessibility");
    } catch {
      screenshotFilename = null; // report still stands without the shot
    } finally {
      await chrome.scripting
        .executeScript({
          target: { tabId },
          func: () => {
            document.getElementById("bugpacket-a11y-highlight")?.remove();
            document
              .querySelectorAll(".bugpacket-a11y-flag")
              .forEach((el) => el.classList.remove("bugpacket-a11y-flag"));
          },
        })
        .catch(() => {});
    }
  }

  await chrome.storage.session
    .set({ [`acAccessibility:${tabId}`]: result })
    .catch(() => {});
  return {
    markdown: result.markdown,
    summary: A11Y.summaryLine(result),
    counts: result.counts,
    screenshotFilename,
    usage: allowance,
    // Counted only when the popup confirms the clipboard copy.
    reportUseToken: allowance.unlimited ? null : issueReportUseToken(tabId),
  };
}


// ------------------------------------------------------- visual diff
// Before/after pixel comparison of the visible tab, computed locally.
// Baseline is global (not per-tab) so staging-vs-prod across two tabs
// works; it lives in worker memory with a session-storage backup
// (best-effort — a large PNG can exceed the session quota, the memory
// copy still works until the worker restarts). The compare result is
// kept per-tab like the accessibility result so Copy report / bundle /
// agent send on the after-page include it in the evidence packet.
let pendingVisualBaseline = null;
let pendingVisualDiffImages = null;
const MAX_ANALYZE_WIDTH = 1920; // downscale wider captures for analysis

function baselineInfo(b) {
  if (!b) return null;
  const { dataUrl, ...info } = b;
  void dataUrl;
  return info;
}

async function loadVisualBaseline() {
  if (pendingVisualBaseline) return pendingVisualBaseline;
  try {
    const stored = await chrome.storage.session.get("acVisualBaseline");
    pendingVisualBaseline = stored?.acVisualBaseline || null;
  } catch {
    pendingVisualBaseline = null;
  }
  return pendingVisualBaseline;
}

async function loadVisualDiffResult(tabId) {
  try {
    const key = `acVisualDiff:${tabId}`;
    const stored = await chrome.storage.session.get(key);
    return stored?.[key] || null;
  } catch {
    return null;
  }
}

async function handleVisualBaseline({ tabId }) {
  await assertTabCapturable(tabId);
  const meta = await collectPageMeta(tabId);
  const dataUrl = await captureVisibleTab(tabId);
  const bitmap = await dataUrlToBitmap(dataUrl);
  pendingVisualBaseline = {
    dataUrl,
    url: meta.url,
    title: meta.title,
    width: bitmap.width,
    height: bitmap.height,
    capturedAt: Date.now(),
  };
  bitmap.close();
  chrome.storage.session
    .set({ acVisualBaseline: pendingVisualBaseline })
    .catch(() => {});
  return { baseline: baselineInfo(pendingVisualBaseline) };
}

async function handleVisualStatus() {
  return { baseline: baselineInfo(await loadVisualBaseline()) };
}

async function handleVisualClearBaseline() {
  pendingVisualBaseline = null;
  await chrome.storage.session.remove("acVisualBaseline").catch(() => {});
  return {};
}

async function imageDataFor(dataUrl, targetWidth) {
  const bitmap = await dataUrlToBitmap(dataUrl);
  const scale = bitmap.width > targetWidth ? targetWidth / bitmap.width : 1;
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, width, height);
  const imageData = ctx.getImageData(0, 0, width, height);
  return { bitmap, canvas, ctx, imageData, width, height, scale };
}

async function handleVisualCompare({ tabId }) {
  await assertTabCapturable(tabId);
  const baseline = await loadVisualBaseline();
  if (!baseline) {
    throw new Error(
      "No baseline yet — save a baseline screenshot first, change the " +
        "page, then compare."
    );
  }
  const state = await getLicenseState();
  const allowance = await assertAdvancedAvailable(state);
  const meta = await collectPageMeta(tabId);
  const afterDataUrl = await captureVisibleTab(tabId);

  const before = await imageDataFor(baseline.dataUrl, MAX_ANALYZE_WIDTH);
  const after = await imageDataFor(afterDataUrl, MAX_ANALYZE_WIDTH);
  // Region boxes are reported in original screenshot px.
  const scaleBack = after.scale ? 1 / after.scale : 1;
  const compare = VDIFF.compareImages(
    { data: before.imageData.data, width: before.width, height: before.height },
    { data: after.imageData.data, width: after.width, height: after.height },
    { scale: scaleBack }
  );

  // Diff image: after-frame dimmed to grayscale, changed pixels magenta,
  // region boxes outlined. Built at analysis resolution.
  const diffCanvas = new OffscreenCanvas(compare.width, compare.height);
  const dctx = diffCanvas.getContext("2d");
  const out = dctx.createImageData(compare.width, compare.height);
  for (let y = 0; y < compare.height; y++) {
    for (let x = 0; x < compare.width; x++) {
      const oi = (y * compare.width + x) * 4;
      if (compare.mask[y * compare.width + x]) {
        out.data[oi] = 255; out.data[oi + 1] = 0; out.data[oi + 2] = 255;
        out.data[oi + 3] = 255;
      } else if (x < after.width && y < after.height) {
        const ai = (y * after.width + x) * 4;
        const g = Math.round(
          0.299 * after.imageData.data[ai] +
          0.587 * after.imageData.data[ai + 1] +
          0.114 * after.imageData.data[ai + 2]
        );
        const dim = Math.round(g * 0.45 + 140);
        out.data[oi] = dim; out.data[oi + 1] = dim; out.data[oi + 2] = dim;
        out.data[oi + 3] = 255;
      } else {
        out.data[oi + 3] = 255;
      }
    }
  }
  dctx.putImageData(out, 0, 0);
  dctx.strokeStyle = "#d92d20";
  dctx.lineWidth = Math.max(2, Math.round(compare.width / 640));
  for (const r of compare.regions) {
    dctx.strokeRect(
      r.x / scaleBack, r.y / scaleBack,
      r.width / scaleBack, r.height / scaleBack
    );
  }
  before.bitmap.close();
  after.bitmap.close();
  const diffBlob = await diffCanvas.convertToBlob({ type: "image/png" });
  const diffDataUrl = await blobToDataUrl(diffBlob);
  const diffFilename = await downloadPng(diffDataUrl, "visual-diff");

  const result = VDIFF.buildResult(compare, {
    beforeUrl: baseline.url,
    beforeTitle: baseline.title,
    beforeAt: baseline.capturedAt,
    afterUrl: meta.url,
    afterTitle: meta.title,
    afterAt: Date.now(),
    viewport: meta.viewport,
  });
  // Report sizes in original screenshot px, not analysis px.
  result.beforeSize = { width: baseline.width, height: baseline.height };
  const afterBitmap = await dataUrlToBitmap(afterDataUrl);
  result.afterSize = { width: afterBitmap.width, height: afterBitmap.height };
  afterBitmap.close();
  result.sizeChanged =
    result.beforeSize.width !== result.afterSize.width ||
    result.beforeSize.height !== result.afterSize.height;
  result.markdown = VDIFF.buildVisualDiffMarkdown(result);

  pendingVisualDiffImages = {
    tabId,
    afterAt: result.afterAt,
    beforeDataUrl: baseline.dataUrl,
    afterDataUrl,
    diffDataUrl,
  };
  await chrome.storage.session
    .set({ [`acVisualDiff:${tabId}`]: result })
    .catch(() => {});
  return {
    markdown: result.markdown,
    summary: VDIFF.summaryLine(result),
    changedPercent: result.changedPercent,
    changedPixels: result.changedPixels,
    regions: result.regions,
    diffFilename,
    usage: allowance,
    // Counted only when the popup confirms the clipboard copy.
    reportUseToken: allowance.unlimited ? null : issueReportUseToken(tabId),
  };
}

// ------------------------------------------------------- page checks
// Performance metrics, SEO meta and broken-link checks, collected in the
// tab on the user's click. No new permissions. The link check requests
// the page's own links (max 50 unique) from the page context, so
// same-origin targets answer fully and CORS-blocked cross-origin ones
// come back "unknown" rather than falsely "broken". Results are kept
// per-tab (sections merged) so Copy report / bundle / agent send on the
// same page include them.
async function loadPageChecks(tabId) {
  try {
    const key = `acPageChecks:${tabId}`;
    const stored = await chrome.storage.session.get(key);
    return stored?.[key] || null;
  } catch {
    return null;
  }
}

// Runs in the page. Self-contained: no closure over worker state.
async function collectPageCheckRaw(kind) {
  const metaContent = (sel) =>
    document.querySelector(sel)?.getAttribute("content") || "";
  if (kind === "performance") {
    const nav = performance.getEntriesByType("navigation")[0] || {};
    const paint = Object.fromEntries(
      performance.getEntriesByType("paint").map((e) => [e.name, e.startTime])
    );
    const lcpEntries = performance.getEntriesByType("largest-contentful-paint");
    const cls = performance
      .getEntriesByType("layout-shift")
      .filter((e) => !e.hadRecentInput)
      .reduce((sum, e) => sum + e.value, 0);
    const long = performance.getEntriesByType("longtask");
    const resources = performance.getEntriesByType("resource");
    const byType = {};
    for (const r of resources) {
      const t = r.initiatorType || "other";
      byType[t] = byType[t] || { count: 0, transferSize: 0 };
      byType[t].count++;
      byType[t].transferSize += r.transferSize || 0;
    }
    return {
      navigation: {
        ttfb: nav.responseStart || null,
        domContentLoaded: nav.domContentLoadedEventEnd || null,
        loadEvent: nav.loadEventEnd || null,
        transferSize: nav.transferSize || null,
      },
      paint: {
        firstPaint: paint["first-paint"] || null,
        firstContentfulPaint: paint["first-contentful-paint"] || null,
      },
      lcp: lcpEntries.length ? lcpEntries[lcpEntries.length - 1].startTime : null,
      cls,
      longTasks: {
        count: long.length,
        totalMs: long.reduce((s, e) => s + e.duration, 0),
        maxMs: long.reduce((m, e) => Math.max(m, e.duration), 0),
      },
      resources: {
        count: resources.length,
        transferSize: resources.reduce((s, r) => s + (r.transferSize || 0), 0),
        byType,
        largest: [...resources]
          .sort((a, b) => (b.transferSize || 0) - (a.transferSize || 0))
          .slice(0, 10)
          .map((r) => ({
            name: r.name, type: r.initiatorType,
            transferSize: r.transferSize || 0, duration: r.duration,
          })),
      },
      domNodes: document.getElementsByTagName("*").length,
      jsHeapUsed: performance.memory?.usedJSHeapSize || null,
    };
  }
  if (kind === "seo") {
    const headings = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")];
    let skips = 0, prev = 0;
    for (const h of headings) {
      const level = Number(h.tagName[1]);
      if (prev && level > prev + 1) skips++;
      prev = level;
    }
    const images = [...document.images];
    return {
      title: document.title,
      metaDescription: metaContent('meta[name="description" i]'),
      canonical: document.querySelector('link[rel="canonical" i]')?.href || "",
      robots: metaContent('meta[name="robots" i]'),
      viewport: metaContent('meta[name="viewport" i]'),
      lang: document.documentElement.lang || "",
      h1Count: document.querySelectorAll("h1").length,
      h1Text: document.querySelector("h1")?.textContent || "",
      headingSkips: skips,
      imageCount: images.length,
      imagesMissingAlt: images.filter((i) => !i.hasAttribute("alt")).length,
      ogTitle: metaContent('meta[property="og:title"]'),
      ogDescription: metaContent('meta[property="og:description"]'),
      ogImage: metaContent('meta[property="og:image"]'),
      twitterCard: metaContent('meta[name="twitter:card" i]'),
      structuredDataCount: document.querySelectorAll('script[type="application/ld+json"]').length,
      favicon: document.querySelector('link[rel~="icon" i]')?.href || "",
      charset: document.characterSet || "",
    };
  }
  // links
  const anchors = [...document.querySelectorAll("a[href]")];
  const seen = new Map();
  for (const a of anchors) {
    const href = a.href;
    if (!seen.has(href)) seen.set(href, (a.textContent || "").trim().slice(0, 120));
  }
  const unique = [...seen.entries()];
  const MAX = 50;
  const toCheck = unique.slice(0, MAX);
  const results = new Array(toCheck.length);
  let cursor = 0;
  async function checkOne([href, text]) {
    const entry = { href, text, status: null, finalUrl: "", error: "" };
    let url;
    try { url = new URL(href); } catch { entry.error = "invalid URL"; return entry; }
    if (!/^https?:$/.test(url.protocol)) return entry; // classified skipped
    if (url.origin === location.origin && url.pathname === location.pathname && url.hash) {
      const id = decodeURIComponent(url.hash.slice(1));
      entry.anchorMissing = !(document.getElementById(id) || document.querySelector(`[name="${CSS.escape(id)}"]`));
      entry.status = entry.anchorMissing ? null : 200;
      return entry;
    }
    const attempt = async (method) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      try {
        return await fetch(href, { method, redirect: "follow", credentials: "same-origin", signal: ctrl.signal });
      } finally { clearTimeout(timer); }
    };
    try {
      let res = await attempt("HEAD");
      if (res.status === 405 || res.status === 501) res = await attempt("GET");
      entry.status = res.status;
      entry.finalUrl = res.url || "";
      entry.redirected = !!res.redirected;
      res.body?.cancel().catch(() => {});
    } catch (err) {
      entry.error = err?.name === "AbortError" ? "timed out" : "blocked (CORS/network)";
    }
    return entry;
  }
  async function worker() {
    while (cursor < toCheck.length) {
      const i = cursor++;
      results[i] = await checkOne(toCheck[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, toCheck.length) }, worker));
  return { totalOnPage: anchors.length, truncated: unique.length > MAX, links: results };
}

async function handlePageCheck({ tabId, kind }) {
  if (!["performance", "seo", "links"].includes(kind)) {
    throw new Error("Unknown page check.");
  }
  await assertTabCapturable(tabId);
  const state = await getLicenseState();
  const allowance = await assertAdvancedAvailable(state);
  const meta = await collectPageMeta(tabId);
  let raw;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: collectPageCheckRaw,
      args: [kind],
    });
    raw = results?.[0]?.result;
  } catch {
    throw new Error(
      "Couldn't run this check on the page (the site may block " +
        "extension scripts). Try reloading the tab, then run it again."
    );
  }
  if (!raw) throw new Error("Page check returned no result.");
  const result = PCHECKS.NORMALIZERS[kind](raw, {
    url: meta.url, title: meta.title, capturedAt: Date.now(),
  });
  const merged = PCHECKS.mergePageChecks(await loadPageChecks(tabId), kind, result);
  await chrome.storage.session
    .set({ [`acPageChecks:${tabId}`]: merged })
    .catch(() => {});
  return {
    kind,
    markdown: merged.sections[kind].markdown,
    summary: PCHECKS.summaryLine(kind, result),
    counts: result.counts || null,
    issues: result.issues || null,
    usage: allowance,
    reportUseToken: allowance.unlimited ? null : issueReportUseToken(tabId),
  };
}

// ------------------------------------------------------- annotation editor
async function handleCaptureForEditor({ tabId }) {
  await assertTabCapturable(tabId);
  const dataUrl = await captureVisibleTab(tabId);
  pendingEditorImage = { dataUrl, sourceTabId: tabId, capturedAt: Date.now() };
  // Backup copy in session storage in case the worker restarts before the
  // editor page asks for the image. Best-effort: very large screenshots
  // can exceed the session quota, the in-memory copy still works.
  chrome.storage.session
    .set({ acPendingEditorImage: pendingEditorImage })
    .catch(() => {});
  await chrome.tabs.create({ url: chrome.runtime.getURL("editor.html") });
  return {};
}

async function handleEditorGetImage() {
  if (pendingEditorImage) return pendingEditorImage;
  const { acPendingEditorImage } = await chrome.storage.session
    .get("acPendingEditorImage")
    .catch(() => ({}));
  if (acPendingEditorImage) {
    pendingEditorImage = acPendingEditorImage;
    return pendingEditorImage;
  }
  throw new Error("No screenshot waiting. Capture one from the popup first.");
}

async function handleEditorSaveImage({ dataUrl, sourceTabId }) {
  if (!dataUrl) throw new Error("Missing edited image.");
  pendingBundleScreenshot = {
    dataUrl,
    sourceTabId,
    capturedAt: pendingEditorImage?.capturedAt || Date.now(),
  };
  return {};
}

const handlers = {
  "ac:capture-visible": handleCaptureVisible,
  "ac:capture-fullpage": handleCaptureFullPage,
  "ac:start-element-picker": handleStartPicker,
  "ac:extract-text": handleExtractText,
  "ac:element-selected": handleElementSelected,
  "ac:evidence-status": handleEvidenceStatus,
  "ac:evidence-toggle": handleEvidenceToggle,
  "ac:evidence-ping": handleEvidencePing,
  "ac:evidence-gate-query": handleEvidenceGateQuery,
  "ac:complete-report-filing": handleCompleteReportFiling,
  "ac:clear-report-draft": handleClearReportDraft,
  "ac:export-bundle": handleExportBundle,
  "ac:copy-markdown": handleCopyMarkdown,
  "ac:share-report": handleShareReport,
  "ac:html-report": handleHtmlReport,
  "ac:prepare-tracker-issue": handlePrepareTrackerIssue,
  "ac:bridge-status": handleBridgeStatus,
  "ac:bridge-connect": handleBridgeConnect,
  "ac:bridge-disconnect": handleBridgeDisconnect,
  "ac:send-to-agent": handleSendToAgent,
  "ac:accessibility-check": handleAccessibilityCheck,
  "ac:visual-baseline": handleVisualBaseline,
  "ac:visual-status": handleVisualStatus,
  "ac:visual-clear-baseline": handleVisualClearBaseline,
  "ac:visual-compare": handleVisualCompare,
  "ac:page-check": handlePageCheck,
  "ac:capture-for-editor": handleCaptureForEditor,
  "ac:editor-get-image": handleEditorGetImage,
  "ac:editor-save-image": handleEditorSaveImage,
  // Backwards-compatible alias for an editor tab opened before an update.
  "ac:editor-save-redacted": handleEditorSaveImage,
  "ac:license-status": handleLicenseStatus,
  "ac:license-open-checkout": handleLicenseOpenCheckout,
  "ac:license-activate": handleLicenseActivate,
  "ac:license-deactivate": handleLicenseDeactivate,
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = handlers[msg?.type];
  if (!handler) return false;
  handler(msg, sender)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((err) =>
      sendResponse({
        ok: false,
        error: friendlyError(err),
        // Machine-readable codes (e.g. "pro_required") let the popup
        // show the upgrade panel instead of a plain error.
        ...(err?.code
          ? { code: err.code, feature: err.feature, usage: err.usage || null }
          : {}),
      })
    );
  return true; // async response
});
