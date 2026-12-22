// BugPacket — popup UI.
// The popup is a thin client of the background worker's message API.
// It owns the clipboard (service workers can't write to it) and status text.

const AC = globalThis.ACEvidence;
const LIC = globalThis.BugPacketLicense;
const statusEl = document.getElementById("status");
const buttons = {
  visible: document.getElementById("btn-visible"),
  fullpage: document.getElementById("btn-fullpage"),
  element: document.getElementById("btn-element"),
  text: document.getElementById("btn-text"),
  accessibility: document.getElementById("btn-accessibility"),
  visualBaseline: document.getElementById("btn-visual-baseline"),
  visualCompare: document.getElementById("btn-visual-compare"),
  checkPerformance: document.getElementById("btn-check-performance"),
  checkSeo: document.getElementById("btn-check-seo"),
  checkLinks: document.getElementById("btn-check-links"),
  checkAll: document.getElementById("btn-check-all"),
  evidence: document.getElementById("btn-evidence"),
  redact: document.getElementById("btn-redact"),
  bundle: document.getElementById("btn-bundle"),
  markdown: document.getElementById("btn-markdown"),
  github: document.getElementById("btn-github"),
  linear: document.getElementById("btn-linear"),
  jira: document.getElementById("btn-jira"),
  saveSettings: document.getElementById("btn-save-settings"),
  sendAgent: document.getElementById("btn-send-agent"),
  shareLink: document.getElementById("btn-share-link"),
  htmlReport: document.getElementById("btn-html-report"),
  bridgeConnect: document.getElementById("btn-bridge-connect"),
  bridgeDisconnect: document.getElementById("btn-bridge-disconnect"),
  upgrade: document.getElementById("btn-upgrade"),
  activateLicense: document.getElementById("btn-activate-license"),
  newReport: document.getElementById("btn-new-report"),
  feedback: document.getElementById("btn-feedback"),
  feedbackPrompt: document.getElementById("btn-feedback-prompt"),
  feedbackDismiss: document.getElementById("btn-feedback-dismiss"),
  haveKey: document.getElementById("btn-have-key"),
  getPro: document.getElementById("btn-get-pro"),
};
const planBadge = document.getElementById("plan-badge");
const usageLine = document.getElementById("usage-line");
const otherTabHint = document.getElementById("other-tab-hint");
const draftWarning = document.getElementById("draft-warning");
const feedbackPromptEl = document.getElementById("feedback-prompt");
const upgradePanel = document.getElementById("upgrade-panel");
const upgradeReason = document.getElementById("upgrade-reason");
const upgradeList = document.getElementById("upgrade-list");
const licenseLine = document.getElementById("license-line");
const licenseKeyInput = document.getElementById("license-key-input");
const licenseError = document.getElementById("license-error");
const bridgeFields = {
  port: document.getElementById("setting-bridge-port"),
  token: document.getElementById("setting-bridge-token"),
};
const bridgeStatusText = document.getElementById("bridge-status-text");
const bridgeDetails = document.getElementById("bridge-settings");
const reportFields = {
  title: document.getElementById("report-title-input"),
  steps: document.getElementById("report-steps"),
  expected: document.getElementById("report-expected"),
  actual: document.getElementById("report-actual"),
};
const reportSaveState = document.getElementById("report-save-state");
const settingsDetails = document.getElementById("tracker-settings");
const settingFields = {
  githubRepo: document.getElementById("setting-github-repo"),
  linearTeam: document.getElementById("setting-linear-team"),
  jiraBaseUrl: document.getElementById("setting-jira-base"),
  jiraProject: document.getElementById("setting-jira-project"),
  jiraIssueType: document.getElementById("setting-jira-issue-type"),
};
let currentTabId = null;
let currentTabUrl = "";
let draftOrigin = "";
let draftCreatedAt = null;
let suppressDraftSave = false;
let reportSaveTimer = null;
const evidenceLabel = document.getElementById("evidence-label");
const evidenceSub = document.getElementById("evidence-sub");

function setStatus(message, kind = "") {
  statusEl.textContent = message;
  statusEl.className = kind;
}

function setBusy(busy) {
  for (const btn of Object.values(buttons)) btn.disabled = busy;
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error("No active tab found.");
  currentTabId = tab.id;
  currentTabUrl = tab.url || "";
  // Fail closed: only http/https pages are capturable. A missing tab.url
  // (what Chrome exposes on chrome:// pages without host access), file://
  // pages, browser-internal schemes, and the Web Store all get the
  // friendly error instead of slipping through an empty-string check.
  let capturable = false;
  try {
    const parsed = new URL(tab.url || "");
    capturable =
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname !== "chromewebstore.google.com" &&
      !(
        parsed.hostname === "chrome.google.com" &&
        parsed.pathname.startsWith("/webstore")
      );
  } catch {
    capturable = false;
  }
  if (!capturable) {
    throw new Error(
      "This page can't be captured (browser-internal or Web Store page). Open a regular website and try again."
    );
  }
  return tab;
}

function readReportForm() {
  return AC.normalizeReport({
    title: reportFields.title.value,
    steps: reportFields.steps.value,
    expected: reportFields.expected.value,
    actual: reportFields.actual.value,
  });
}

function renderDraftWarning() {
  const currentOrigin = AC.reportOrigin(currentTabUrl);
  const report = readReportForm();
  if (
    draftOrigin &&
    currentOrigin &&
    draftOrigin !== currentOrigin &&
    AC.hasReportContent(report)
  ) {
    draftWarning.textContent =
      `These details were written for ${draftOrigin}; this tab is on ` +
      `${currentOrigin}. Tap New report if it's a different bug.`;
    draftWarning.hidden = false;
  } else {
    draftWarning.hidden = true;
    draftWarning.textContent = "";
  }
}

async function saveReportDraft() {
  if (suppressDraftSave) return;
  if (!currentTabId) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    currentTabId = tab?.id || null;
    currentTabUrl = tab?.url || currentTabUrl;
  }
  if (!currentTabId) return;
  const report = readReportForm();
  if (!AC.hasReportContent(report)) {
    await chrome.storage.session.remove(`acReportDraft:${currentTabId}`);
    draftOrigin = "";
    draftCreatedAt = null;
    reportSaveState.textContent = "No draft";
    renderDraftWarning();
    return;
  }
  if (!draftOrigin) {
    draftOrigin = AC.reportOrigin(currentTabUrl);
    draftCreatedAt = Date.now();
  }
  reportSaveState.textContent = "Saving…";
  await chrome.storage.session.set({
    [`acReportDraft:${currentTabId}`]: {
      report,
      origin: draftOrigin,
      createdAt: draftCreatedAt,
      updatedAt: Date.now(),
    },
  });
  reportSaveState.textContent = "Saved";
  renderDraftWarning();
}

function scheduleReportSave() {
  reportSaveState.textContent = "Unsaved changes";
  clearTimeout(reportSaveTimer);
  reportSaveTimer = setTimeout(() => {
    saveReportDraft().catch(() => {
      reportSaveState.textContent = "Could not save draft";
    });
  }, 250);
}

for (const field of Object.values(reportFields)) {
  field.addEventListener("input", scheduleReportSave);
}

async function loadReportDraft() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab?.id || null;
  currentTabUrl = tab?.url || "";
  if (!currentTabId) return;
  const key = `acReportDraft:${currentTabId}`;
  const stored = await chrome.storage.session.get(key).catch(() => ({}));
  const draft = AC.normalizeReportDraft(stored?.[key]);
  draftOrigin = draft.origin;
  draftCreatedAt = draft.createdAt;
  reportFields.title.value = draft.report.title;
  reportFields.steps.value = draft.report.steps;
  reportFields.expected.value = draft.report.expected;
  reportFields.actual.value = draft.report.actual;
  reportSaveState.textContent = AC.hasReportContent(draft.report)
    ? "Saved"
    : "No draft";
  if (AC.hasReportContent(draft.report)) {
    document.getElementById("report-details").open = true;
  }
  renderDraftWarning();
}

// Clear the form + stored draft after a report is filed (or via the
// explicit New report button) so the next bug never inherits stale text.
async function clearReportForm({ notifyBackground = true } = {}) {
  suppressDraftSave = true;
  clearTimeout(reportSaveTimer);
  for (const field of Object.values(reportFields)) field.value = "";
  draftOrigin = "";
  draftCreatedAt = null;
  reportSaveState.textContent = "No draft";
  renderDraftWarning();
  try {
    if (currentTabId) {
      await chrome.storage.session.remove(`acReportDraft:${currentTabId}`);
      if (notifyBackground) {
        await chrome.runtime
          .sendMessage({ type: "ac:clear-report-draft", tabId: currentTabId })
          .catch(() => {});
      }
    }
  } finally {
    suppressDraftSave = false;
  }
}

buttons.newReport.addEventListener("click", async () => {
  await clearReportForm();
  setStatus("New report started.", "ok");
  reportFields.title.focus();
});

function readTrackerSettings() {
  return AC.normalizeTrackerSettings({
    githubRepo: settingFields.githubRepo.value,
    linearTeam: settingFields.linearTeam.value,
    jiraBaseUrl: settingFields.jiraBaseUrl.value,
    jiraProject: settingFields.jiraProject.value,
    jiraIssueType: settingFields.jiraIssueType.value,
  });
}

async function saveTrackerSettings() {
  const settings = readTrackerSettings();
  await chrome.storage.local.set({ acTrackerSettings: settings });
  return settings;
}

async function loadTrackerSettings() {
  const stored = await chrome.storage.local.get("acTrackerSettings").catch(() => ({}));
  const settings = AC.normalizeTrackerSettings(stored?.acTrackerSettings);
  settingFields.githubRepo.value = settings.githubRepo;
  settingFields.linearTeam.value = settings.linearTeam;
  settingFields.jiraBaseUrl.value = settings.jiraBaseUrl;
  settingFields.jiraProject.value = settings.jiraProject;
  settingFields.jiraIssueType.value = settings.jiraIssueType;
}

async function callBackground(type, extra = {}) {
  const tab = await activeTab();
  await saveReportDraft();
  const res = await chrome.runtime.sendMessage({ type, tabId: tab.id, ...extra });
  if (!res) throw new Error("No response from the extension. Try again.");
  if (!res.ok) {
    const err = new Error(res.error || "Something went wrong.");
    err.code = res.code;
    err.feature = res.feature;
    err.usage = res.usage || null;
    throw err;
  }
  return res;
}

async function copyImageToClipboard(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

// ------------------------------------------------------------ Pro licensing
// Free unlimited captures/basic reports; advanced QA checks and
// sharing free up to 15 advanced reports/month; Pro unlimited
// advanced. The background worker enforces this; the popup only
// mirrors it with the remaining-count line and upgrade panel.
let licenseState = null; // null = not loaded yet; treat clicks as allowed
// and let the background's pro_required response drive the panel.

function renderUsage(usage) {
  const u = usage || licenseState?.usage;
  if (!u) {
    usageLine.textContent = "";
    return;
  }
  const resetNote = u.resetsOn
    ? ` Resets ${new Date(`${u.resetsOn}T00:00:00`).toLocaleDateString(
        undefined,
        { month: "short", day: "numeric" }
      )}.`
    : "";
  usageLine.textContent = u.unlimited
    ? "Pro · unlimited captures and advanced reports."
    : `Free unlimited captures · ${u.remaining} of ${u.limit} advanced reports left this month.${resetNote}`;
}

function renderLicense() {
  const paid = !!licenseState?.paid;
  renderUsage();
  if (paid) upgradePanel.hidden = true;
  planBadge.textContent = paid ? "PRO" : "Free";
  planBadge.classList.toggle("pro", paid);
  buttons.haveKey.hidden = paid;
  if (buttons.getPro) buttons.getPro.hidden = paid;
  buttons.upgrade.dataset.checkoutUrl = LIC.POLAR_CHECKOUT_URL;

  licenseLine.textContent = "";
  if (!licenseState) return;
  if (paid) {
    licenseLine.append(
      licenseState.status === "grace"
        ? "BugPacket Pro active (offline grace) · "
        : "BugPacket Pro active · "
    );
    const deactivate = document.createElement("button");
    deactivate.type = "button";
    deactivate.id = "btn-deactivate-license";
    deactivate.textContent = "Deactivate license";
    deactivate.addEventListener("click", deactivateLicense);
    licenseLine.appendChild(deactivate);
  } else {
    licenseLine.append(`Free plan · Pro is ${LIC.PRO_PRICING.summary} · `);
    const upgrade = document.createElement("button");
    upgrade.type = "button";
    upgrade.textContent = "Upgrade";
    upgrade.addEventListener("click", () => showUpgradePanel());
    licenseLine.appendChild(upgrade);
    if (licenseState.status === "invalid") {
      licenseLine.append(" · license inactive");
    }
  }
}

async function refreshLicenseState() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "ac:license-status" });
    if (res?.ok) licenseState = res;
  } catch {
    /* keep previous state; background still enforces gating */
  }
  renderLicense();
  return licenseState;
}

function showUpgradePanel(featureId, usage) {
  const u = usage || licenseState?.usage;
  upgradeReason.textContent = u && !u.unlimited && u.remaining === 0
    ? `You've used ${u.used} of ${u.limit} free advanced reports this month. ` +
      `Basic captures and Markdown copies stay unlimited; Pro makes ` +
      `advanced QA checks and sharing unlimited.`
    : "Free unlimited captures. Advanced QA checks and sharing included " +
      `up to ${LIC.FREE_ADVANCED_LIMIT} reports/month. Pro makes advanced features unlimited.`;
  upgradeList.textContent = "";
  for (const feature of LIC.PRO_FEATURES) {
    const li = document.createElement("li");
    li.textContent = feature.label;
    upgradeList.appendChild(li);
  }
  upgradePanel.hidden = false;
  upgradePanel.scrollIntoView({ block: "nearest", behavior: "smooth" });
  setStatus(
    `Pro is ${LIC.PRO_PRICING.summary}. Paste your key above, or upgrade there.`,
    "info"
  );
}

function handleProError(err) {
  if (err?.code === "pro_required") {
    if (licenseState) licenseState.paid = false;
    renderLicense();
    showUpgradePanel(err.feature);
    return true;
  }
  if (err?.code === "free_cap_reached") {
    if (licenseState && err.usage) licenseState.usage = err.usage;
    renderLicense();
    showUpgradePanel("unlimited-advanced", err.usage);
    return true;
  }
  return false;
}

// Feedback channel: Tally form URL first, mailto fallback
// (see license.js FEEDBACK_URL/FEEDBACK_EMAIL).
function openFeedback() {
  const feedback = licenseState?.feedback || {
    url: LIC.FEEDBACK_URL,
    email: LIC.FEEDBACK_EMAIL,
    configured: LIC.isFeedbackConfigured(),
  };
  if (/^https?:\/\//i.test(feedback.url || "")) {
    window.open(feedback.url, "_blank", "noopener");
    setStatus("Opening the feedback form — thank you.", "ok");
  } else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(feedback.email || "")) {
    window.open(
      `mailto:${feedback.email}?subject=${encodeURIComponent("BugPacket feedback")}`,
      "_blank",
      "noopener"
    );
    setStatus("Opening your mail app — thank you.", "ok");
  } else {
    setStatus(
      "Feedback channel isn't configured in this build yet (FEEDBACK_URL placeholder).",
      "info"
    );
  }
  feedbackPromptEl.hidden = true;
}

buttons.feedback.addEventListener("click", openFeedback);
buttons.feedbackPrompt.addEventListener("click", openFeedback);
buttons.feedbackDismiss.addEventListener("click", () => {
  feedbackPromptEl.hidden = true;
});

function maybeShowFeedbackPrompt(due) {
  if (due) feedbackPromptEl.hidden = false;
}

// Confirm a completed filing with the worker: counts the free report
// (Markdown token), clears the stored draft, weekly feedback prompt.
async function completeFiling(action, reportUseToken) {
  try {
    const res = await chrome.runtime.sendMessage({
      type: "ac:complete-report-filing",
      tabId: currentTabId,
      action,
      reportUseToken: reportUseToken || null,
    });
    if (res?.ok) {
      if (licenseState && res.usage) licenseState.usage = res.usage;
      renderUsage(res.usage);
      maybeShowFeedbackPrompt(res.feedbackPrompt);
      return res;
    }
  } catch {
    /* draft clearing below still applies locally */
  }
  return null;
}

async function openCheckout() {
  setBusy(true);
  try {
    const res = await chrome.runtime.sendMessage({
      type: "ac:license-open-checkout",
    });
    if (!res?.ok) throw new Error(res?.error || "Could not open checkout.");
    setStatus(
      "Opening checkout. After paying, paste the key from your email above.",
      "ok"
    );
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
}

buttons.upgrade.addEventListener("click", openCheckout);
buttons.haveKey.addEventListener("click", () => {
  showUpgradePanel();
  licenseKeyInput.focus();
});
if (buttons.getPro) {
  buttons.getPro.addEventListener("click", () => showUpgradePanel());
}
licenseKeyInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") buttons.activateLicense.click();
});
buttons.activateLicense.addEventListener("click", async () => {
  const key = licenseKeyInput.value.trim();
  licenseError.hidden = true;
  licenseError.textContent = "";
  if (!key) {
    licenseError.textContent = "Paste your license key first.";
    licenseError.hidden = false;
    return;
  }
  setBusy(true);
  setStatus("Checking your key…", "busy");
  try {
    const res = await chrome.runtime.sendMessage({
      type: "ac:license-activate",
      key,
    });
    if (!res?.ok) {
      const err = new Error(res?.error || "License activation failed.");
      err.code = res?.code;
      throw err;
    }
    licenseState = { ...licenseState, ...res };
    licenseKeyInput.value = "";
    renderLicense();
    setStatus("Pro activated on this device. Thank you!", "ok");
  } catch (err) {
    licenseError.textContent = err.message;
    licenseError.hidden = false;
    setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});

async function deactivateLicense() {
  setBusy(true);
  setStatus("Deactivating license…", "busy");
  try {
    const res = await chrome.runtime.sendMessage({
      type: "ac:license-deactivate",
    });
    if (!res?.ok) throw new Error(res?.error || "Deactivation failed.");
    licenseState = { ...licenseState, ...res };
    renderLicense();
    setStatus(
      res.confirmed
        ? "License deactivated on this device. You're back on the Free plan."
        : "License removed from this device (Polar couldn't be reached " +
            "to free the activation slot — it may still count there).",
      "ok"
    );
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
}

// --------------------------------------------------------------- visible area
buttons.visible.addEventListener("click", async () => {
  setBusy(true);
    setStatus("Taking screenshot…", "busy");
  try {
    const res = await callBackground("ac:capture-visible");
    let copied = true;
    try {
      await copyImageToClipboard(res.dataUrl);
    } catch {
      copied = false;
    }
    setStatus(
      copied
        ? `Saved ${res.filename} — also copied, ready to paste.`
        : `Saved ${res.filename}.`,
      "ok"
    );
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});

// ------------------------------------------------------------------ full page
// Progress pings from the worker while a long page stitches.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "ac:capture-progress" && msg.total > 1) {
    setStatus(
      `Capturing full page — tile ${msg.done} of ${msg.total}…`,
      "busy"
    );
  }
});

buttons.fullpage.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Capturing whole page — it will scroll for a moment…", "busy");
  try {
    const res = await callBackground("ac:capture-fullpage");
    setStatus(
      `Saved ${res.filename} (${res.width}×${res.height}px)` +
        (res.truncated
          ? `. Captured the first ${Number(res.cssHeight || 0).toLocaleString()} ` +
            `of ${Number(res.originalCssHeight || 0).toLocaleString()} CSS px ` +
            `height — the rest was truncated.`
          : "."),
      "ok"
    );
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});

// -------------------------------------------------------------------- element
buttons.element.addEventListener("click", async () => {
  setBusy(true);
  try {
    await callBackground("ac:start-element-picker");
    setStatus("Click the part of the page you want. Esc cancels.", "busy");
    // Close so the click that picks the element lands on the page, not on
    // dismissing this popup. The background worker finishes the capture and
    // confirms with an in-page toast.
    setTimeout(() => window.close(), 450);
  } catch (err) {
    setStatus(err.message, "error");
    setBusy(false);
  }
});

// ----------------------------------------------------------------------- text
buttons.text.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Copying page text…", "busy");
  try {
    const res = await callBackground("ac:extract-text");
    await navigator.clipboard.writeText(res.text);
    setStatus(
      `Copied ${res.charCount.toLocaleString()} characters` +
        (res.fromSelection ? " from your selection" : " of page text") +
        (res.truncated ? " (truncated at 100,000)" : "") +
        " as Markdown.",
      "ok"
    );
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});


// ------------------------------------------------------------ accessibility
buttons.accessibility.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Running accessibility check on this page…", "busy");
  try {
    const res = await callBackground("ac:accessibility-check");
    await navigator.clipboard.writeText(res.markdown);
    const filing = await completeFiling("accessibility-check", res.reportUseToken);
    const usage = filing?.usage || res.usage;
    setStatus(
      `${res.summary} Report copied — paste it anywhere.` +
        (res.screenshotFilename
          ? ` Highlighted screenshot saved as ${res.screenshotFilename}.`
          : "") +
        " It is also attached to Copy report / bundle / agent send on this page." +
        (usage && !usage.unlimited
          ? ` ${usage.remaining} free advanced reports left this month.`
          : ""),
      res.counts?.violationNodes ? "info" : "ok"
    );
  } catch (err) {
    if (!handleProError(err)) setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});


// ------------------------------------------------------------ visual diff
const visualBaselineLine = document.getElementById("visual-baseline-line");

function renderVisualBaseline(baseline) {
  if (!baseline) {
    visualBaselineLine.textContent =
      "No baseline saved yet. Save one, change the page (deploy, reload, " +
      "another tab), then compare.";
    return;
  }
  const when = new Date(baseline.capturedAt).toLocaleTimeString();
  visualBaselineLine.textContent =
    `Baseline: ${baseline.title || baseline.url} ` +
    `(${baseline.width}×${baseline.height}, saved ${when}). ` +
    "Compare on this or another tab.";
}

async function refreshVisualState() {
  try {
    const res = await callBackground("ac:visual-status");
    renderVisualBaseline(res.baseline);
  } catch {
    renderVisualBaseline(null);
  }
}

buttons.visualBaseline.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Saving baseline screenshot…", "busy");
  try {
    const res = await callBackground("ac:visual-baseline");
    renderVisualBaseline(res.baseline);
    setStatus(
      "Baseline saved locally. Change the page, then tap Compare now.",
      "ok"
    );
  } catch (err) {
    if (!handleProError(err)) setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});

buttons.visualCompare.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Comparing with baseline…", "busy");
  try {
    const res = await callBackground("ac:visual-compare");
    await navigator.clipboard.writeText(res.markdown);
    const filing = await completeFiling("visual-diff", res.reportUseToken);
    const usage = filing?.usage || res.usage;
    setStatus(
      `${res.summary} Report copied — paste it anywhere.` +
        (res.diffFilename ? ` Diff image saved as ${res.diffFilename}.` : "") +
        " It is also attached to Copy report / bundle / agent send on this page." +
        (usage && !usage.unlimited
          ? ` ${usage.remaining} free advanced reports left this month.`
          : ""),
      res.changedPixels ? "info" : "ok"
    );
  } catch (err) {
    if (!handleProError(err)) setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});


// ------------------------------------------------------------ page checks
function wirePageCheck(button, kind, busyText) {
  button.addEventListener("click", async () => {
    setBusy(true);
    setStatus(busyText, "busy");
    try {
      const res = await callBackground("ac:page-check", { kind });
      await navigator.clipboard.writeText(res.markdown);
      const filing = await completeFiling(`page-check-${kind}`, res.reportUseToken);
      const usage = filing?.usage || res.usage;
      setStatus(
        `${res.summary} Report copied — paste it anywhere.` +
          " It is also attached to Copy report / bundle / agent send on this page." +
          (usage && !usage.unlimited
            ? ` ${usage.remaining} free advanced reports left this month.`
            : ""),
        "info"
      );
    } catch (err) {
      if (!handleProError(err)) setStatus(err.message, "error");
    } finally {
      setBusy(false);
    }
  });
}
// ------------------------------------------------- one-click: check everything
const ALL = globalThis.BugPacketAllChecks;
function renderSummaryCard(entries) {
  const card = document.getElementById("summary-card");
  const { headline, counts } = ALL.summarize(entries);
  document.getElementById("summary-headline").textContent = headline;
  document.getElementById("summary-counts").textContent =
    `${counts.ok} ok · ${counts.warn} warn · ${counts.fail} fail` +
    (counts.skipped ? ` · ${counts.skipped} skipped` : "");
  const rows = document.getElementById("summary-rows");
  rows.textContent = "";
  for (const e of entries) {
    const li = document.createElement("li");
    const pill = document.createElement("span");
    pill.className = `pill ${e.status}`;
    pill.textContent = e.status.toUpperCase();
    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = e.label;
    const summary = document.createElement("span");
    summary.className = "row-summary";
    summary.textContent = e.summary || "";
    li.append(pill, label, summary);
    rows.appendChild(li);
  }
  const fixes = entries.flatMap((e) =>
    ALL.suggestionsFor(e).map((s) => `${e.label}: ${s}`)
  );
  const fixesBox = document.getElementById("summary-fixes");
  const fixesList = document.getElementById("summary-fixes-list");
  fixesList.textContent = "";
  for (const f of fixes.slice(0, 6)) {
    const li = document.createElement("li");
    li.textContent = f;
    fixesList.appendChild(li);
  }
  fixesBox.hidden = fixes.length === 0;
  card.hidden = false;
  card.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

buttons.checkAll.addEventListener("click", async () => {
  setBusy(true);
  const entries = [];
  let firstToken = null;
  const run = async (id, label, type, extra = {}) => {
    setStatus(`Checking ${label.toLowerCase()}…`, "busy");
    try {
      const res = await callBackground(type, extra);
      if (!firstToken && res.reportUseToken) firstToken = res.reportUseToken;
      entries.push({
        id, label, status: ALL.statusFor(id, res),
        summary: res.summary || "", markdown: res.markdown || "",
      });
    } catch (err) {
      if (err?.code === "free_cap_reached" || err?.code === "pro_required") throw err;
      entries.push({ id, label, status: "error", summary: err.message });
    }
  };
  try {
    await run("accessibility", "Accessibility", "ac:accessibility-check");
    await run("performance", "Performance", "ac:page-check", { kind: "performance" });
    await run("seo", "SEO meta", "ac:page-check", { kind: "seo" });
    await run("links", "Broken links", "ac:page-check", { kind: "links" });
    const visual = await callBackground("ac:visual-status").catch(() => null);
    if (visual?.baseline) {
      await run("visual", "Visual diff", "ac:visual-compare");
      refreshVisualState();
    } else {
      entries.push({
        id: "visual", label: "Visual diff", status: "skipped",
        summary: "No baseline yet — save one below to include it.",
      });
    }
    const markdown = ALL.buildCombinedMarkdown(entries, {
      url: currentTabUrl, capturedAt: Date.now(),
    });
    await navigator.clipboard.writeText(markdown);
    // One combined report = one advanced-report count (only first token confirmed).
    const filing = await completeFiling("check-everything", firstToken);
    renderSummaryCard(entries);
    const { headline } = ALL.summarize(entries);
    const usage = filing?.usage;
    setStatus(
      `${headline}. Full report copied — paste it anywhere.` +
        (usage && !usage.unlimited
          ? ` ${usage.remaining} free advanced reports left this month.`
          : ""),
      "ok"
    );
  } catch (err) {
    if (!handleProError(err)) setStatus(err.message, "error");
    if (entries.length) renderSummaryCard(entries);
  } finally {
    setBusy(false);
  }
});

wirePageCheck(buttons.checkPerformance, "performance", "Reading performance metrics for this load…");
wirePageCheck(buttons.checkSeo, "seo", "Checking SEO meta on this page…");
wirePageCheck(buttons.checkLinks, "links", "Checking this page's links (max 50 requests)…");

// ------------------------------------------------------------ evidence mode
let evidenceOn = false;

function renderEvidenceState(status) {
  evidenceOn = !!status?.enabled;
  buttons.evidence.setAttribute("aria-pressed", String(evidenceOn));
  evidenceLabel.textContent = evidenceOn
    ? status.armed === false
      ? "Recording paused"
      : "Recording — tap to stop"
    : "Record this bug";
  evidenceSub.textContent = evidenceOn
    ? status.armed === false
      ? (status.pausedReason ||
          "Paused on this tab. Reopen BugPacket here to resume.") +
        (status.pausedAt
          ? ` Paused since ${new Date(status.pausedAt).toLocaleTimeString()}` +
            (status.pausedOrigin ? ` at ${status.pausedOrigin}` : "") +
            " — that gap is marked in the report."
          : "")
      : `Recording this tab (${status.consoleCount} console, ` +
        `${status.networkCount} network, ${status.stepCount || 0} steps so far). ` +
        `Do the thing that breaks, then copy the report below.`
    : "Turn on, do the thing that breaks, then copy the report below. " +
      "What you type is never recorded.";
  otherTabHint.hidden = !(status?.recordingOnAnotherTab && !evidenceOn);
  if (status?.usage) {
    if (licenseState) licenseState.usage = status.usage;
    renderUsage(status.usage);
  }
}

async function refreshEvidenceState() {
  try {
    renderEvidenceState(await callBackground("ac:evidence-status"));
  } catch {
    // Restricted page etc. — leave the toggle showing Off; clicking any
    // action surfaces the friendly error.
    renderEvidenceState({ enabled: false, recordingOnAnotherTab: false });
  }
}

buttons.evidence.addEventListener("click", async () => {
  // Evidence mode is free (monthly cap applies at Markdown-copy time).
  setBusy(true);
  try {
    const res = await callBackground("ac:evidence-toggle", {
      enable: !evidenceOn,
    });
    if (res.enabled) {
      setStatus(
        "Evidence mode on — recording. Now do the thing that breaks.",
        "ok"
      );
    } else {
      setStatus("Evidence mode off. Recording discarded.", "ok");
    }
    await refreshEvidenceState();
  } catch (err) {
    if (!handleProError(err)) setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});

// ------------------------------------------------------------------- redact
buttons.redact.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Opening the editor…", "busy");
  try {
    await callBackground("ac:capture-for-editor");
    setStatus("Editor opened — mark it up, blur anything private.", "ok");
    setTimeout(() => window.close(), 600);
  } catch (err) {
    setStatus(err.message, "error");
    setBusy(false);
  }
});

// ------------------------------------------------------------------- bundle
buttons.bundle.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Packing your .zip…", "busy");
  try {
    const res = await callBackground("ac:export-bundle");
    await clearReportForm({ notifyBackground: false });
    if (res.usage) { if (licenseState) licenseState.usage = res.usage; renderUsage(res.usage); }
    maybeShowFeedbackPrompt(res.feedbackPrompt);
    setStatus(
      `Saved ${res.filename} — screenshot (${res.screenshotSource}), ` +
        `${res.consoleCount} console, ${res.networkCount} network, ` +
        `${res.stepCount || 0} recorded steps. Report filed — draft cleared.` +
        (res.agentPush?.sent ? " Also sent to your local agent." : "") +
        (res.warning ? ` ${res.warning}` : "") +
        (res.evidenceEnabled
          ? ""
          : " Evidence mode was off on this tab, so logs are empty."),
      res.evidenceEnabled && !res.warning ? "ok" : "info"
    );
    await refreshEvidenceState();
  } catch (err) {
    if (!handleProError(err)) setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});

// ----------------------------------------------------------------- markdown
buttons.markdown.addEventListener("click", async () => {
  // Basic Markdown copy is unlimited. If the report contains advanced
  // check sections (or is also sent to the agent), the worker issues a
  // one-time advanced token counted after the copy succeeds.
  setBusy(true);
  setStatus("Building your report…", "busy");
  try {
    const res = await callBackground("ac:copy-markdown");
    if (res.empty) {
      if (res.usage) renderUsage(res.usage);
      setStatus(
        res.guidance ||
          "Nothing to copy yet — turn on Evidence mode first, or add details.",
        "info"
      );
      return;
    }
    await navigator.clipboard.writeText(res.markdown);
    const filing = await completeFiling("copy-markdown", res.reportUseToken);
    await clearReportForm({ notifyBackground: false });
    const usage = filing?.usage || res.usage;
    setStatus(
      "Copied issue Markdown — paste it anywhere. Report filed — draft cleared." +
        (res.advanced && usage && !usage.unlimited
          ? ` ${usage.remaining} free advanced reports left this month.`
          : " Basic captures and copies stay unlimited.") +
        (res.warning ? ` ${res.warning}` : "") +
        (res.agentPush?.sent ? " Also sent to your local agent." : ""),
      res.warning ? "info" : "ok"
    );
  } catch (err) {
    if (!handleProError(err)) setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});

// ------------------------------------------------------------ share link
// Serverless: the encrypted text report rides in the app URL's
// #fragment (never sent to the server). Advanced sharing: empty
// reports don't count, and the count is confirmed only after the
// link is on the clipboard, so a too-large report never counts.
buttons.shareLink.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Building your share link…", "busy");
  try {
    const res = await callBackground("ac:share-report");
    if (res.empty) {
      if (res.usage) renderUsage(res.usage);
      setStatus(res.guidance || "Nothing to share yet.", "info");
      return;
    }
    const password = document.getElementById("share-password-input").value;
    const share = await globalThis.BugPacketShare.createShareUrl({
      markdown: res.markdown,
      title: res.title,
      sourceUrl: res.sourceUrl,
      password,
    });
    await navigator.clipboard.writeText(share.url);
    const filing = await completeFiling("share-link", res.reportUseToken);
    await clearReportForm({ notifyBackground: false });
    const usage = filing?.usage || res.usage;
    setStatus(
      (share.mode === "password"
        ? "Password-protected share link copied — send the password separately. "
        : "Share link copied — anyone with the full link can open it. ") +
        "Screenshots are not included " +
        "(use the .zip bundle for images). Report filed — draft cleared." +
        (usage && !usage.unlimited
          ? ` ${usage.remaining} free advanced reports left this month.`
          : "") +
        (res.warning ? ` ${res.warning}` : ""),
      "info"
    );
  } catch (err) {
    if (!handleProError(err)) setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});

// ------------------------------------------------------------ HTML report
buttons.htmlReport.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Building your offline HTML report…", "busy");
  try {
    const res = await callBackground("ac:html-report");
    if (res.empty) {
      if (res.usage) renderUsage(res.usage);
      setStatus(res.guidance || "Nothing to download yet.", "info");
      return;
    }
    const html = globalThis.BugPacketShare.standaloneHtmlReport(
      res.title || "BugPacket report",
      res.markdown,
      [
        `Generated ${new Date().toLocaleString()}`,
        res.sourceUrl ? `Source: ${res.sourceUrl}` : "",
      ]
    );
    const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.setAttribute("download", globalThis.BugPacketShare.safeReportFilename(res.title));
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const filing = await completeFiling("html-report", res.reportUseToken);
    await clearReportForm({ notifyBackground: false });
    const usage = filing?.usage || res.usage;
    setStatus(
      "HTML report downloaded — it opens offline. Check it before forwarding." +
        (usage && !usage.unlimited
          ? ` ${usage.remaining} free advanced reports left this month.`
          : "") +
        (res.warning ? ` ${res.warning}` : ""),
      "info"
    );
  } catch (err) {
    if (!handleProError(err)) setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});

// ------------------------------------------------------------ tracker issues
buttons.saveSettings.addEventListener("click", async () => {
  setBusy(true);
  try {
    await saveTrackerSettings();
    setStatus("Tracker settings saved locally in this browser.", "ok");
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});

function focusTrackerSetting(tracker, settings) {
  settingsDetails.open = true;
  let field = null;
  if (tracker === "github" && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(settings.githubRepo)) {
    field = settingFields.githubRepo;
  } else if (tracker === "jira" && !settings.jiraBaseUrl) {
    field = settingFields.jiraBaseUrl;
  } else if (tracker === "jira" && !settings.jiraProject) {
    field = settingFields.jiraProject;
  }
  if (field) {
    field.focus();
    field.scrollIntoView({ block: "center" });
    return true;
  }
  return false;
}

async function createTrackerIssue(tracker, label) {
  setBusy(true);
  setStatus(`Opening ${label}…`, "busy");
  try {
    const settings = await saveTrackerSettings();
    if (focusTrackerSetting(tracker, settings)) {
      throw new Error(`Fill in the ${label} settings first, then try again.`);
    }
    const res = await callBackground("ac:prepare-tracker-issue", {
      tracker,
      settings,
    });
    await navigator.clipboard.writeText(res.fullMarkdown);
    const opened = window.open(res.url, "_blank", "noopener");
    if (!opened) {
      throw new Error(
        `${label} popup was blocked. Full Markdown is on your clipboard; ` +
          `allow popups for this extension and try again.`
      );
    }
    await completeFiling(`tracker-${tracker}`, res.reportUseToken);
    await clearReportForm({ notifyBackground: false });
    setStatus(
      `Opening ${label} with your report filled in. Draft cleared.` +
        (res.warning ? ` ${res.warning}` : ""),
      res.truncated || res.warning ? "info" : "ok"
    );
  } catch (err) {
    if (!handleProError(err)) setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
}

buttons.github.addEventListener("click", () => createTrackerIssue("github", "GitHub"));
buttons.linear.addEventListener("click", () => createTrackerIssue("linear", "Linear"));
buttons.jira.addEventListener("click", () => createTrackerIssue("jira", "Jira"));


// ------------------------------------------------------------ agent bridge
function renderBridgeState(status) {
  if (!status) {
    bridgeStatusText.textContent = "Agent bridge: not connected.";
    return;
  }
  if (status.connected) {
    bridgeStatusText.textContent =
      `Bridge: connected to 127.0.0.1:${status.port}` +
      (status.lastSentAt
        ? ` · last sent ${new Date(status.lastSentAt).toLocaleTimeString()}`
        : "");
  } else if (status.state === "connecting") {
    bridgeStatusText.textContent = `Bridge: connecting to 127.0.0.1:${status.port}…`;
  } else if (status.lastError) {
    bridgeStatusText.textContent = `Bridge: ${status.lastError}`;
  } else {
    bridgeStatusText.textContent = "Agent bridge: not connected.";
  }
  if (status.port && !bridgeFields.port.value) {
    bridgeFields.port.value = status.port;
  }
}

async function refreshBridgeState() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "ac:bridge-status" });
    if (res?.ok) renderBridgeState(res);
  } catch {
    renderBridgeState(null);
  }
}

buttons.bridgeConnect.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Connecting to your agent…", "busy");
  try {
    const res = await chrome.runtime.sendMessage({
      type: "ac:bridge-connect",
      port: Number(bridgeFields.port.value) || 47821,
      token: bridgeFields.token.value.trim(),
    });
    if (!res?.ok) {
      const err = new Error(res?.error || "Could not connect to the bridge.");
      err.code = res?.code;
      err.feature = res?.feature;
      throw err;
    }
    renderBridgeState(res);
    setStatus(
      `Connected to the agent bridge on 127.0.0.1:${res.port}. ` +
        "Copied reports will also go to your agent.",
      "ok"
    );
  } catch (err) {
    if (!handleProError(err)) setStatus(err.message, "error");
    await refreshBridgeState();
  } finally {
    setBusy(false);
  }
});

buttons.bridgeDisconnect.addEventListener("click", async () => {
  setBusy(true);
  try {
    const res = await chrome.runtime.sendMessage({ type: "ac:bridge-disconnect" });
    renderBridgeState(res);
    setStatus("Agent bridge disconnected.", "ok");
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    setBusy(false);
  }
});

buttons.sendAgent.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Sending to your agent…", "busy");
  try {
    const res = await callBackground("ac:send-to-agent");
    if (res.empty) {
      if (res.usage) { if (licenseState) licenseState.usage = res.usage; renderUsage(res.usage); }
      setStatus(res.guidance, "info");
      return;
    }
    if (res.usage) { if (licenseState) licenseState.usage = res.usage; renderUsage(res.usage); }
    setStatus(
      `Sent to your local agent — ${res.consoleCount} console, ` +
        `${res.networkCount} network, ${res.stepCount} recorded steps` +
        (res.screenshotIncluded
          ? ", screenshot included."
          : `. Screenshot omitted: ${res.screenshotOmittedReason}`) +
        (res.warning ? ` ${res.warning}` : "") +
        (res.evidenceEnabled
          ? ""
          : " Evidence mode was off on this tab, so logs/steps are empty."),
      res.evidenceEnabled && !res.warning ? "ok" : "info"
    );
    await refreshBridgeState();
    await refreshEvidenceState();
  } catch (err) {
    if (!handleProError(err)) {
      setStatus(err.message, "error");
      bridgeDetails.open = true;
    }
    await refreshBridgeState();
  } finally {
    setBusy(false);
  }
});

(async () => {
  await Promise.allSettled([loadReportDraft(), loadTrackerSettings()]);
  await refreshLicenseState();
  await refreshEvidenceState();
  await refreshBridgeState();
  await refreshVisualState();
})();
