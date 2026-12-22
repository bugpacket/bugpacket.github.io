// BugPacket — content script.
// Injected on demand via chrome.scripting (activeTab), never declared with
// broad host permissions. Handles page-side work: measuring, scrolling,
// hiding fixed/sticky elements during stitching, the element picker,
// text extraction, and in-page toast feedback.
(() => {
  if (window.__agentCaptureInjected) return;
  window.__agentCaptureInjected = true;

  // Evidence relay: the MAIN-world hook (evidence-hook.js) pings here
  // when new entries land; forward the ping to the background worker,
  // which probes the hook buffers via executeScript so they persist
  // across reloads. Entries themselves never travel via postMessage —
  // page scripts can neither read the evidence stream nor inject fake
  // entries through it. The worker only probes tabs with a session.
  window.addEventListener("message", (event) => {
    try {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.__bugpacketEvidencePing !== true) return;
      chrome.runtime.sendMessage({ type: "ac:evidence-ping" }).catch(() => {});
    } catch {
      /* relay is best-effort */
    }
  });

  function iframeKind(el) {
    if (!el || el.tagName !== "IFRAME") return null;
    try {
      // contentDocument is non-null only for same-origin frames.
      return el.contentDocument ? "same-origin" : "cross-origin";
    } catch {
      return "cross-origin";
    }
  }

  function iframeCounts() {
    let total = 0;
    let sameOrigin = 0;
    try {
      const frames = document.querySelectorAll("iframe");
      total = frames.length;
      for (const frame of frames) {
        if (iframeKind(frame) === "same-origin") sameOrigin += 1;
      }
    } catch {
      /* counts are best-effort */
    }
    return {
      iframeCount: total,
      sameOriginIframeCount: sameOrigin,
      crossOriginIframeCount: Math.max(0, total - sameOrigin),
    };
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextFrames = () =>
    new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  // ---------------------------------------------------------------- page info
  function pageInfo() {
    const doc = document.documentElement;
    const body = document.body;
    return {
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      docWidth: Math.max(
        doc ? doc.scrollWidth : 0,
        body ? body.scrollWidth : 0,
        window.innerWidth
      ),
      docHeight: Math.max(
        doc ? doc.scrollHeight : 0,
        body ? body.scrollHeight : 0,
        window.innerHeight
      ),
      devicePixelRatio: window.devicePixelRatio || 1,
      title: document.title,
      url: location.href,
      ...iframeCounts(),
    };
  }

  async function scrollTo(x, y) {
    // 'instant' overrides CSS scroll-behavior: smooth, which would otherwise
    // animate the jump and ruin frame alignment.
    window.scrollTo({ left: x, top: y, behavior: "instant" });
    await nextFrames();
    await sleep(70); // let lazy images / sticky bars settle
    return { scrollX: window.scrollX, scrollY: window.scrollY };
  }

  // ------------------------------------------------------- fixed/sticky hiding
  let hiddenFixed = null; // [{el, visibility, priority}]
  let selectedElement = null; // element chosen in the picker, if any

  function hideFixed(exceptSelected = false) {
    // Extension UI must never end up in a capture.
    clearCaptureUi();
    if (hiddenFixed) return { hidden: hiddenFixed.length };

    // For element capture, keep the selected element and its ancestors
    // visible (the element may itself be fixed/sticky, or live inside a
    // sticky container); hide everything else fixed/sticky so headers and
    // overlays don't cover the element once it is scrolled to the top.
    const keep = new Set();
    if (exceptSelected && selectedElement?.isConnected) {
      for (let el = selectedElement; el; el = el.parentElement) keep.add(el);
    }

    hiddenFixed = [];
    const els = document.querySelectorAll("body *");
    // Cap the scan so pathological DOMs don't hang the capture.
    const limit = Math.min(els.length, 12000);
    for (let i = 0; i < limit; i++) {
      const el = els[i];
      if (keep.has(el)) continue;
      const pos = getComputedStyle(el).position;
      if (pos === "fixed" || pos === "sticky") {
        hiddenFixed.push({
          el,
          visibility: el.style.getPropertyValue("visibility"),
          priority: el.style.getPropertyPriority("visibility"),
        });
        el.style.setProperty("visibility", "hidden", "important");
      }
    }
    return { hidden: hiddenFixed.length };
  }

  function restoreFixed() {
    selectedElement = null;
    if (!hiddenFixed) return { restored: 0 };
    for (const { el, visibility, priority } of hiddenFixed) {
      if (visibility) el.style.setProperty("visibility", visibility, priority);
      else el.style.removeProperty("visibility");
    }
    const n = hiddenFixed.length;
    hiddenFixed = null;
    return { restored: n };
  }

  // ------------------------------------------------------------ text extract
  function cleanText(raw) {
    const lines = raw
      .split("\n")
      .map((l) => l.replace(/[ \t ]+/g, " ").trim());
    const out = [];
    let blankRun = 0;
    for (const line of lines) {
      if (!line) {
        blankRun++;
        if (blankRun <= 1 && out.length) out.push("");
      } else {
        blankRun = 0;
        out.push(line);
      }
    }
    return out.join("\n").trim();
  }

  function extractText() {
    const MAX_CHARS = 100000;
    const selection = (window.getSelection()?.toString() || "").trim();
    let mainText = "";
    let fromSelection = false;

    if (selection) {
      mainText = selection;
      fromSelection = true;
    } else {
      // Prefer the largest article/main region; fall back to <body>.
      let best = null;
      let bestLen = 0;
      for (const el of document.querySelectorAll('article, main, [role="main"]')) {
        const len = (el.innerText || "").trim().length;
        if (len > bestLen) {
          bestLen = len;
          best = el;
        }
      }
      const root = best && bestLen >= 200 ? best : document.body;
      if (!root) throw new Error("No readable content on this page.");
      const clone = root.cloneNode(true);
      clone
        .querySelectorAll(
          "script, style, noscript, nav, header, footer, aside, form, button, svg, iframe, [aria-hidden='true']"
        )
        .forEach((n) => n.remove());
      mainText = clone.innerText || clone.textContent || "";
    }

    let cleaned = cleanText(mainText);
    if (!cleaned) throw new Error("No readable text found on this page.");
    let truncated = false;
    if (cleaned.length > MAX_CHARS) {
      cleaned = cleaned.slice(0, MAX_CHARS);
      truncated = true;
    }
    const title = document.title || "(untitled)";
    return {
      title,
      url: location.href,
      text: `# ${title}\n\nSource: ${location.href}\n\n${cleaned}\n`,
      charCount: cleaned.length,
      truncated,
      fromSelection,
    };
  }

  // ------------------------------------------------------------------- toast
  let toastEl = null;
  let toastTimer = null;

  function toast(message, ok = true) {
    if (toastEl) toastEl.remove();
    if (toastTimer) clearTimeout(toastTimer);
    toastEl = document.createElement("div");
    toastEl.textContent = message;
    Object.assign(toastEl.style, {
      position: "fixed",
      left: "50%",
      bottom: "28px",
      transform: "translateX(-50%)",
      zIndex: "2147483647",
      background: ok ? "#1f2430" : "#7f1d1d",
      color: "#fff",
      font: "14px/1.4 -apple-system, 'Segoe UI', Roboto, sans-serif",
      padding: "10px 16px",
      borderRadius: "10px",
      boxShadow: "0 8px 28px rgba(0,0,0,.35)",
      pointerEvents: "none",
      maxWidth: "80vw",
      textAlign: "center",
    });
    document.documentElement.appendChild(toastEl);
    toastTimer = setTimeout(() => {
      toastEl?.remove();
      toastEl = null;
    }, 3600);
    return {};
  }

  // ------------------------------------------------------------ element picker
  let picker = null; // {overlay, label, current, cleanup}

  function startPicker() {
    if (picker) return { alreadyActive: true };
    selectedElement = null;

    const overlay = document.createElement("div");
    Object.assign(overlay.style, {
      position: "fixed",
      zIndex: "2147483646",
      border: "2px solid #7c3aed",
      background: "rgba(124,58,237,.12)",
      borderRadius: "3px",
      pointerEvents: "none",
      display: "none",
      boxSizing: "border-box",
    });
    const label = document.createElement("div");
    Object.assign(label.style, {
      position: "fixed",
      zIndex: "2147483647",
      background: "#7c3aed",
      color: "#fff",
      font: "12px/1.4 ui-monospace, Menlo, Consolas, monospace",
      padding: "2px 8px",
      borderRadius: "6px",
      pointerEvents: "none",
      display: "none",
      whiteSpace: "nowrap",
    });
    document.documentElement.append(overlay, label);
    const prevCursor = document.documentElement.style.cursor;
    document.documentElement.style.cursor = "crosshair";

    const state = { overlay, label, current: null, cleanup };
    picker = state;

    function positionOverlay(el) {
      const r = el.getBoundingClientRect();
      const kind = iframeKind(el);
      Object.assign(overlay.style, {
        display: "block",
        left: `${r.left}px`,
        top: `${r.top}px`,
        width: `${r.width}px`,
        height: `${r.height}px`,
        // Over an iframe the top document stops receiving mouse events,
        // so the overlay becomes a shield that explains the limitation
        // and still captures the frame area on click. Elsewhere it must
        // not block hover tracking.
        pointerEvents: kind ? "auto" : "none",
        cursor: kind ? "pointer" : "",
      });
      const tag = el.tagName.toLowerCase();
      const cls =
        typeof el.className === "string" && el.className.trim()
          ? "." + el.className.trim().split(/\s+/)[0]
          : "";
      label.textContent =
        kind === "cross-origin"
          ? `iframe (cross-origin) · ${Math.round(r.width)}×${Math.round(r.height)} — click captures the frame area; its console/network/steps can't be recorded`
          : kind === "same-origin"
            ? `iframe (same-origin) · ${Math.round(r.width)}×${Math.round(r.height)} — click captures the frame area; evidence recording covers it`
            : `${tag}${cls} · ${Math.round(r.width)}×${Math.round(r.height)}`;
      label.style.maxWidth = kind ? "420px" : "";
      label.style.whiteSpace = kind ? "normal" : "nowrap";
      label.style.display = "block";
      label.style.left = `${Math.max(0, r.left)}px`;
      // Put the label above the element, or below if there's no room.
      const labelH = kind ? 48 : 26;
      label.style.top = r.top > labelH + 4 ? `${r.top - labelH}px` : `${r.bottom + 6}px`;
    }

    function onMouseMove(e) {
      if (e.target === overlay || e.target === label) return;
      const el = document.elementFromPoint(e.clientX, e.clientY);
      if (!el || el === overlay || el === label) return;
      state.current = el;
      positionOverlay(el);
    }

    function onMouseOver(e) {
      // Entering an iframe: mouseover fires on the iframe element itself
      // before events stop reaching the top document.
      const el = e.target;
      if (el && el.tagName === "IFRAME" && el !== state.current) {
        state.current = el;
        positionOverlay(el);
      }
    }

    function onOverlayLeave(e) {
      overlay.style.pointerEvents = "none";
      const el = document.elementFromPoint(e.clientX, e.clientY);
      if (el && el !== overlay && el !== label) {
        state.current = el;
        positionOverlay(el);
      }
    }

    function onScroll() {
      if (state.current) positionOverlay(state.current);
    }

    function onClick(e) {
      e.preventDefault();
      e.stopPropagation();
      const el = state.current || document.elementFromPoint(e.clientX, e.clientY);
      cleanup();
      if (!el) {
        selectedElement = null;
        toast("BugPacket: no element selected.", false);
        return;
      }
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) {
        selectedElement = null;
        toast("BugPacket: that element is too small to capture.", false);
        return;
      }
      // Remember the element so the capture can hide fixed/sticky overlays
      // (e.g. a sticky header) without hiding the element itself.
      selectedElement = el;
      // Document coordinates: the background worker scrolls this region into
      // view tile by tile and stitches it, so elements larger than the
      // viewport still capture in full (up to the height cap).
      chrome.runtime.sendMessage({
        type: "ac:element-selected",
        rect: {
          x: r.left + window.scrollX,
          y: r.top + window.scrollY,
          width: r.width,
          height: r.height,
        },
      });
    }

    function onKeyDown(e) {
      if (e.key === "Escape") {
        e.preventDefault();
        selectedElement = null;
        cleanup();
        toast("BugPacket: element capture cancelled.");
      }
    }

    function cleanup() {
      document.removeEventListener("mousemove", onMouseMove, true);
      document.removeEventListener("mouseover", onMouseOver, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      overlay.remove();
      label.remove();
      document.documentElement.style.cursor = prevCursor;
      if (picker === state) picker = null;
    }

    overlay.addEventListener("click", onClick, true);
    overlay.addEventListener("mouseleave", onOverlayLeave);
    document.addEventListener("mousemove", onMouseMove, true);
    document.addEventListener("mouseover", onMouseOver, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    return { started: true };
  }

  // Remove extension UI (picker overlay/label, toast) so it is never
  // captured. Does not clear selectedElement: element capture needs it
  // after the picker has closed.
  function clearCaptureUi() {
    if (picker) picker.cleanup();
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = null;
    if (toastEl) toastEl.remove();
    toastEl = null;
    return {};
  }

  // ------------------------------------------------------------------ router
  const handlers = {
    "ac:ping": () => ({}),
    "ac:get-page-info": () => pageInfo(),
    "ac:scroll-to": (msg) => scrollTo(msg.x, msg.y),
    "ac:clear-capture-ui": () => clearCaptureUi(),
    "ac:hide-fixed": (msg) => hideFixed(msg.exceptSelected === true),
    "ac:restore-fixed": () => restoreFixed(),
    "ac:extract-text": () => extractText(),
    "ac:start-picker": () => startPicker(),
    "ac:toast": (msg) => toast(msg.message, msg.ok !== false),
  };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const handler = handlers[msg?.type];
    if (!handler) return false;
    Promise.resolve()
      .then(() => handler(msg))
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) =>
        sendResponse({ ok: false, error: String(err?.message || err) })
      );
    return true; // async response
  });
})();
