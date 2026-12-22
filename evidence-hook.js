// BugPacket — evidence hook (page MAIN world).
//
// Installed two ways:
//   - Dynamically registered at document_start (with evidence-gate.js)
//     while any evidence session is on, scoped to the recording tab's
//     origin. In this mode the hook starts DORMANT: wrappers pass
//     through and nothing is buffered until the isolated-world gate
//     confirms with the background worker that THIS tab has an active
//     evidence session and activates it with a per-session nonce.
//     Until that verdict arrives (normally well under a second; hard
//     cap a few seconds) entries sit in a page-memory quarantine so
//     load-time errors on the recording tab aren't lost to the async
//     gate round-trip. Quarantined entries are never pinged, probed,
//     or transmitted; if the worker says this tab has no session (or
//     never answers), the quarantine is discarded and the hook
//     removes itself, leaving no buffer behind.
//   - Injected on demand via chrome.scripting (world: "MAIN") when the
//     user turns on evidence mode / resumes; the worker seeds an
//     already-activated init in that case.
//
// Wraps console.*, window error events, fetch, and XMLHttpRequest,
// buffering the most recent entries in window.__acEvidence for the
// background worker to collect on export.
//
// Deliberate design choices (store review + privacy):
//   - No `debugger` permission / CDP: that permission triggers a scary
//     install warning and deep review. The trade-off is that only activity
//     AFTER evidence mode is enabled is captured — the UI says so plainly.
//   - Request/response bodies and headers are NEVER recorded. Only method,
//     sanitized URL, status, and duration.
//   - Step trail records element descriptors only (tag, role, accessible
//     name, id/class hints), including focus/typing steps. Typed text
//     (including contentEditable prose), passwords, and field values are
//     NEVER read — this file contains no field-value access at all.
//   - Sensitive query values are stripped and secret-looking text in
//     console/error messages is scrubbed before buffering.
//   - Entries never leave the page via postMessage: the hook only pings
//     (no content, no session id) and the worker probes the buffers via
//     executeScript. Page scripts cannot read the evidence stream from
//     messages or inject entries through them.
//   - Everything stays in page memory until the user exports a bundle;
//     nothing is sent anywhere.
//   - Fully reversible: __acEvidence.restore() unwraps everything.
//
// This file must be self-contained (it runs in the page, not the
// extension), so the URL sanitizer + secret scrubber below duplicate
// evidence-lib.js. Keep the two in sync.
(() => {
  const w = window;
  if (w.__acEvidence) return; // already installed on this page

  const MAX_ENTRIES = 200;
  const MAX_STEPS = 100;
  const MAX_MESSAGE_CHARS = 2000;
  const DORMANT_TIMEOUT_MS = 6000;

  // ------------------------------------------------------------ URL sanitize
  const SENSITIVE_PARAM =
    /(^|[-_])(code|otp|pin|jwt|bearer|sid|sig|key|auth|session|token|secret|password|passwd|pwd|signature|credential|private|access|refresh|cookie)([-_]|$)|token|secret|password|api[-_]?key|session[-_]?id|csrf|xsrf|passphrase|credentials|private[-_]?key|access[-_]?key|auth[-_]?code|otp[-_]?code|pin[-_]?code|code[-_]?verifier/i;
  const REDACTED = "•••";

  function isTokenLikeSegment(segment) {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      /* keep raw */
    }
    if (decoded.length < 24) return false;
    if (!/^[A-Za-z0-9._~-]+$/.test(decoded)) return false;
    return /[A-Za-z]/.test(decoded) && /\d/.test(decoded);
  }

  const SECRET_KEY =
    "(?:password|passwd|pwd|passphrase|token|access[-_]?token|refresh[-_]?token|id[-_]?token|api[-_]?key|access[-_]?key|secret|client[-_]?secret|auth|authorization|auth[-_]?code|session[-_]?id|session|cookie|credentials?|private[-_]?key|signature|jwt|bearer|otp[-_]?code|otp|pin[-_]?code|pin|code[-_]?verifier|code|csrf|xsrf)";
  function scrubSecrets(value) {
    let text = String(value == null ? "" : value);
    // Embedded URLs first so query masking applies inside prose.
    text = text.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (url) => sanitizeUrl(url));
    // Authorization: Bearer/Basic <credential>, and bare Bearer <token>.
    text = text.replace(
      /(authorization\s*[:=]\s*)(?:bearer|basic|token)?\s*[^\s"',;]+/gi,
      `$1${REDACTED}`
    );
    text = text.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`);
    // JWTs (three base64url segments, header starts with eyJ).
    text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED);
    // Known API-key prefixes.
    text = text.replace(
      /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,})\b/g,
      REDACTED
    );
    // Quoted values may contain spaces ("password": "my secret phrase"):
    // mask the whole quoted span first, or the unquoted pass below would
    // only catch the first word and leak the rest.
    const quotedRe = new RegExp(
      `(["']?${SECRET_KEY}["']?\\s*[:=]\\s*)(["'])([^"']*)\\2`,
      "gi"
    );
    text = text.replace(quotedRe, (match, prefix, quote, val) => {
      const key = prefix.toLowerCase();
      const looksSecret =
        val.length >= 6 ||
        (/\d/.test(val) && val.length >= 4) ||
        /(password|passwd|pwd|passphrase|otp|pin)/.test(key);
      return looksSecret && val ? `${prefix}${quote}${REDACTED}${quote}` : match;
    });
    // key=value / key: value for sensitive keys. The value must look
    // credential-like (not a plain short word/number a log line would
    // legitimately carry, e.g. "code: 500" stays). Trailing sentence
    // punctuation is preserved, not swallowed into the redaction.
    const pairRe = new RegExp(
      `(["']?${SECRET_KEY}["']?\\s*[:=]\\s*)(["']?)([^\\s"',;}\\])]+)\\2`,
      "gi"
    );
    text = text.replace(pairRe, (match, prefix, quote, val) => {
      const key = prefix.toLowerCase();
      const trailing = val.match(/[.,:!?]+$/);
      const core = trailing ? val.slice(0, -trailing[0].length) : val;
      const looksSecret =
        core.length >= 6 ||
        (/\d/.test(core) && core.length >= 4) ||
        /(password|passwd|pwd|passphrase|otp|pin)/.test(key);
      return looksSecret && core
        ? `${prefix}${quote}${REDACTED}${quote}${trailing ? trailing[0] : ""}`
        : match;
    });
    // Long opaque tokens (session ids, hex/base64 blobs).
    text = text.replace(/\b[A-Za-z0-9_-]{40,}\b/g, REDACTED);
    return text;
  }

  function sanitizeUrl(rawUrl) {
    if (!rawUrl) return "";
    let u;
    try {
      u = new URL(String(rawUrl), w.location.href);
    } catch {
      const scheme = String(rawUrl).split(":")[0];
      return /^[a-z][a-z0-9+.-]*$/i.test(scheme) ? `${scheme}:…` : "(invalid URL)";
    }
    if (
      u.protocol !== "http:" &&
      u.protocol !== "https:" &&
      u.protocol !== "ws:" &&
      u.protocol !== "wss:"
    ) {
      return `${u.protocol}…`;
    }
    u.hash = "";
    u.username = "";
    u.password = "";
    u.pathname = u.pathname
      .split("/")
      .map((segment) => (isTokenLikeSegment(segment) ? REDACTED : segment))
      .join("/");
    for (const name of [...u.searchParams.keys()]) {
      if (SENSITIVE_PARAM.test(name)) {
        u.searchParams.set(name, REDACTED);
      }
    }
    const out = u.toString();
    return out.length > 500 ? out.slice(0, 500) + "…" : out;
  }

  // ------------------------------------------------------------ state
  // The background worker may seed activation before injecting this
  // file (manual arm/resume path). The document_start path starts
  // dormant and is activated by evidence-gate.js after it confirms
  // with the worker that THIS tab has an evidence session. Entries
  // carry stable ids (random per hook instance + generation) so the
  // worker can merge buffers without dupes. No session id is ever
  // exposed in the page.
  const init =
    w.__bugpacketEvidenceInit && typeof w.__bugpacketEvidenceInit === "object"
      ? w.__bugpacketEvidenceInit
      : {};
  delete w.__bugpacketEvidenceInit;
  const instanceId = `i${Date.now().toString(36)}${Math.random()
    .toString(36)
    .slice(2, 10)}`;
  const frameUrl = sanitizeUrl(w.location.href);
  let entrySeq = 0;
  let active = false;
  let dormantTimer = null;

  const state = {
    active: false,
    enabledAt: Number(init.enabledAt) || Date.now(),
    generation: Number(init.generation) || 1,
    frameUrl,
    console: [],
    network: [],
    steps: [],
    restore,
    activate,
  };

  function nextEntryId(kind) {
    entrySeq += 1;
    return `${instanceId}:${state.generation}:${kind}:${entrySeq}:${frameUrl}`;
  }

  // Ping-only relay: entries themselves never travel via postMessage
  // (page scripts could read or spoof them). The isolated-world gate /
  // content script forwards the ping and the worker probes the buffers
  // via executeScript. Pings carry no content and no identifiers, and
  // are throttled; a spoofed ping only causes an extra probe.
  let lastPingAt = 0;
  let pingTimer = null;
  function emitPing() {
    if (!active) return;
    const now = Date.now();
    const send = () => {
      lastPingAt = Date.now();
      try {
        if (typeof w.postMessage === "function") {
          w.postMessage(
            { __bugpacketEvidencePing: true },
            w.location.origin || "*"
          );
        }
      } catch {
        /* relay is best-effort */
      }
    };
    if (now - lastPingAt >= 100) {
      send();
    } else if (!pingTimer && typeof w.setTimeout === "function") {
      pingTimer = w.setTimeout(() => {
        pingTimer = null;
        send();
      }, 100 - (now - lastPingAt));
    }
  }

  function activate(params) {
    const p = params && typeof params === "object" ? params : {};
    // Activation requires the per-session nonce issued by the worker
    // (delivered via the isolated-world gate or seeded init). A page
    // script that guesses the message shape without the nonce cannot
    // start buffering.
    if (typeof p.nonce !== "string" || p.nonce.length < 16) return false;
    if (active) {
      // Re-arm after navigation: adopt the new generation so the
      // worker's generation check confirms this hook.
      if (Number(p.generation) > 0) state.generation = Number(p.generation);
      if (Number(p.enabledAt) > 0) state.enabledAt = Number(p.enabledAt);
      return true;
    }
    active = true;
    state.active = true;
    if (Number(p.generation) > 0) state.generation = Number(p.generation);
    if (Number(p.enabledAt) > 0) state.enabledAt = Number(p.enabledAt);
    if (dormantTimer && typeof w.clearTimeout === "function") {
      w.clearTimeout(dormantTimer);
      dormantTimer = null;
    }
    lastRecordedUrl = sanitizeUrl(w.location.href);
    // Anchor the trail at the page/frame where recording (re)started.
    pushStep({
      t: Date.now(),
      kind: "navigation",
      label:
        state.generation > 1
          ? `Page reloaded/navigated to ${lastRecordedUrl} — recording resumed`
          : `Started recording on ${lastRecordedUrl}`,
      url: lastRecordedUrl,
      boundary: state.generation > 1,
    });
    emitPing();
    return true;
  }

  function onActivateMessage(event) {
    try {
      if (event.source !== w) return;
      const data = event.data;
      if (!data) return;
      if (data.__bugpacketEvidenceActivate === true) {
        activate(data);
      } else if (data.__bugpacketEvidenceGateNo === true && !active) {
        // Worker confirmed this tab has no session: discard the
        // quarantine buffer and remove the hook entirely.
        restore();
      }
    } catch {
      /* ignore */
    }
  }
  w.addEventListener("message", onActivateMessage);

  function pushConsole(level, message) {
    // While dormant this is a short-lived quarantine (see header):
    // kept only in page memory pending the gate verdict, never
    // pinged/probed, discarded wholesale if the tab isn't recording.
    const entry = {
      id: nextEntryId("console"),
      t: Date.now(),
      level,
      message: scrubSecrets(String(message)).slice(0, MAX_MESSAGE_CHARS),
      frameUrl,
    };
    state.console.push(entry);
    if (state.console.length > MAX_ENTRIES) state.console.shift();
    emitPing();
  }

  function pushNetwork(entry) {
    const full = { id: nextEntryId("network"), frameUrl, ...entry };
    if (full.error) full.error = scrubSecrets(String(full.error)).slice(0, 300);
    state.network.push(full);
    if (state.network.length > MAX_ENTRIES) state.network.shift();
    emitPing();
  }

  function serializeArg(arg) {
    if (typeof arg === "string") return arg;
    if (arg instanceof Error) {
      return `${arg.name}: ${arg.message}` + (arg.stack ? `\n${arg.stack}` : "");
    }
    if (arg === null || arg === undefined) return String(arg);
    if (typeof arg === "number" || typeof arg === "boolean" || typeof arg === "bigint") {
      return String(arg);
    }
    try {
      const seen = new WeakSet();
      const json = JSON.stringify(arg, (key, value) => {
        // Redact sensitive keys wholesale so logged objects like
        // {password: "...", token: "..."} never enter the buffer.
        if (
          key &&
          /(password|passwd|pwd|token|secret|api[-_]?key|auth|session|cookie|credential|private|signature|jwt|bearer|otp|pin)/i.test(
            key
          )
        ) {
          return REDACTED;
        }
        if (typeof value === "object" && value !== null) {
          if (seen.has(value)) return "[circular]";
          seen.add(value);
        }
        if (typeof value === "function") return "[function]";
        return value;
      });
      return json === undefined ? String(arg) : json;
    } catch {
      try {
        return String(arg);
      } catch {
        return "[unserializable]";
      }
    }
  }

  // ------------------------------------------------------------ console hook
  const originalConsole = {};
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const original = w.console[level];
    if (typeof original !== "function") continue;
    originalConsole[level] = original;
    w.console[level] = function (...args) {
      try {
        pushConsole(level, args.map(serializeArg).join(" "));
      } catch {
        /* never break the page's logging */
      }
      return original.apply(this, args);
    };
  }

  // ------------------------------------------------------------ error events
  function onWindowError(event) {
    try {
      // Resource load failures (img/script/link) surface here with a target
      // element and no message.
      const target = event.target;
      if (target && target !== w && target.tagName) {
        const src = target.src || target.href || "";
        pushConsole(
          "error",
          `Failed to load ${target.tagName.toLowerCase()}: ${sanitizeUrl(src)}`
        );
        return;
      }
      const where =
        event.filename != null
          ? ` (${sanitizeUrl(event.filename)}:${event.lineno || 0}:${event.colno || 0})`
          : "";
      const detail =
        event.error instanceof Error
          ? serializeArg(event.error)
          : event.message || "Unknown error";
      pushConsole("error", `Uncaught ${detail}${where}`);
    } catch {
      /* ignore */
    }
  }

  function onUnhandledRejection(event) {
    try {
      pushConsole("error", `Unhandled promise rejection: ${serializeArg(event.reason)}`);
    } catch {
      /* ignore */
    }
  }

  // Capture phase so resource errors (which don't bubble) are seen too.
  w.addEventListener("error", onWindowError, true);
  w.addEventListener("unhandledrejection", onUnhandledRejection);

  // ------------------------------------------------------------ fetch hook
  const originalFetch = w.fetch;
  if (typeof originalFetch === "function") {
    w.fetch = function (...args) {
      const startedAt = Date.now();
      let method = "GET";
      let url = "";
      try {
        const [input, init] = args;
        if (typeof input === "string" || input instanceof URL) {
          url = String(input);
        } else if (input && typeof input === "object") {
          url = input.url || "";
          if (input.method) method = input.method;
        }
        if (init && init.method) method = init.method;
      } catch {
        /* fall through with defaults */
      }
      const record = (status, error) => {
        try {
          pushNetwork({
            t: startedAt,
            method: String(method).toUpperCase(),
            url: sanitizeUrl(url),
            status,
            durationMs: Date.now() - startedAt,
            ...(error ? { error: String(error).slice(0, 300) } : {}),
          });
        } catch {
          /* ignore */
        }
      };
      let promise;
      try {
        promise = originalFetch.apply(this, args);
      } catch (err) {
        record(0, err?.message || err);
        throw err;
      }
      // Observe without altering the promise the page receives.
      promise.then(
        (res) => record(res?.status || 0),
        (err) => record(0, err?.message || err)
      );
      return promise;
    };
  }

  // ------------------------------------------------------------ XHR hook
  const XHR = w.XMLHttpRequest;
  let originalOpen = null;
  let originalSend = null;
  if (XHR && XHR.prototype) {
    originalOpen = XHR.prototype.open;
    originalSend = XHR.prototype.send;
    const pending = new WeakMap(); // xhr -> {method, url}

    XHR.prototype.open = function (method, url, ...rest) {
      try {
        pending.set(this, { method: String(method || "GET"), url: String(url || "") });
      } catch {
        /* ignore */
      }
      return originalOpen.call(this, method, url, ...rest);
    };

    XHR.prototype.send = function (...args) {
      const info = pending.get(this) || { method: "GET", url: "" };
      const startedAt = Date.now();
      let recorded = false;
      const record = (error) => {
        if (recorded) return;
        recorded = true;
        try {
          pushNetwork({
            t: startedAt,
            method: info.method.toUpperCase(),
            url: sanitizeUrl(info.url),
            status: this.status || 0,
            durationMs: Date.now() - startedAt,
            ...(error ? { error } : {}),
          });
        } catch {
          /* ignore */
        }
      };
      try {
        this.addEventListener("loadend", () =>
          record(this.status === 0 ? "network error or aborted" : undefined)
        );
      } catch {
        /* ignore */
      }
      return originalSend.apply(this, args);
    };
  }


  // ------------------------------------------------------------ step trail
  // Clicks, SPA navigation, and form submits, recorded only while
  // evidence mode is on. Descriptors identify *what* was interacted with
  // (tag, role, accessible name, id/class hints) — never what was typed.
  // evidence-lib.js re-scrubs every string on export as defense-in-depth.
  function pushStep(step) {
    try {
      const full = {
        id: nextEntryId("step"),
        frameUrl,
        ...step,
      };
      state.steps.push(full);
      if (state.steps.length > MAX_STEPS) state.steps.shift();
      emitPing();
    } catch {
      /* never break the page */
    }
  }

  function cleanLabel(text, maxLength = 80) {
    return String(text || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxLength);
  }

  function implicitRole(el) {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute?.("type") || "").toLowerCase();
    if (tag === "a") return el.hasAttribute("href") ? "link" : "";
    if (tag === "button") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      return "textbox";
    }
    if (el.isContentEditable) return "textbox";
    if (tag === "form") return "form";
    if (tag === "nav") return "navigation";
    if (tag === "main") return "main";
    return "";
  }

  function accessibleName(el) {
    try {
      const ariaLabel = cleanLabel(el.getAttribute?.("aria-label"));
      if (ariaLabel) return ariaLabel;
      const labelledBy = el.getAttribute?.("aria-labelledby");
      if (labelledBy) {
        const text = labelledBy
          .split(/\s+/)
          .map((id) => w.document.getElementById(id)?.textContent || "")
          .join(" ");
        const cleaned = cleanLabel(text);
        if (cleaned) return cleaned;
      }
      // Associated <label> text for form controls (the label, not the value).
      if (el.labels?.length) {
        const cleaned = cleanLabel(el.labels[0].textContent);
        if (cleaned) return cleaned;
      }
      const tag = el.tagName.toLowerCase();
      if (tag === "img") {
        const alt = cleanLabel(el.getAttribute?.("alt"));
        if (alt) return alt;
      }
      // Visible text only for non-form, non-editable elements: a form
      // control's textContent can include option lists, a
      // contentEditable's textContent IS the typed prose, and field
      // values are off-limits. Editable/textbox elements get their
      // name from aria-label / label / placeholder / title only.
      const role = (el.getAttribute?.("role") || "").toLowerCase();
      const isTextEntry =
        el.isContentEditable === true ||
        role === "textbox" ||
        role === "searchbox" ||
        ["input", "textarea", "select", "form"].includes(tag);
      if (!isTextEntry) {
        const cleaned = cleanLabel(el.textContent);
        if (cleaned) return cleaned;
      }
      const placeholder = cleanLabel(el.getAttribute?.("placeholder"));
      if (placeholder) return placeholder;
      return cleanLabel(el.getAttribute?.("title"));
    } catch {
      return "";
    }
  }

  function describeElement(el) {
    if (!el || !el.tagName) return null;
    const tag = el.tagName.toLowerCase();
    const descriptor = {
      tag,
      role: cleanLabel(el.getAttribute?.("role"), 40).toLowerCase() || implicitRole(el),
      name: accessibleName(el),
      id: cleanLabel(el.id, 60).replace(/\s+/g, ""),
      classes: Array.from(el.classList || [])
        .map((c) => cleanLabel(c, 40).replace(/\s+/g, ""))
        .filter(Boolean)
        .slice(0, 3),
    };
    if (tag === "input") {
      descriptor.inputType = cleanLabel(el.getAttribute?.("type") || "text", 30).toLowerCase();
    }
    return descriptor;
  }

  const INTERACTIVE_SELECTOR =
    'a, button, [role="button"], [role="link"], [role="tab"], ' +
    '[role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], ' +
    "input, select, textarea, label, summary";

  function onClick(event) {
    try {
      const target = event.target;
      if (!target || target === w.document || !target.tagName) return;
      // Clicks inside a contentEditable land on inner prose nodes;
      // describe the editable root (descriptor only), never the text.
      const editableRoot =
        target.isContentEditable || target.closest?.("[contenteditable]")
          ? target.closest?.("[contenteditable]") || target
          : null;
      const el =
        editableRoot || target.closest?.(INTERACTIVE_SELECTOR) || target;
      // Clicking a <label> also fires a click on its control; keep the
      // control step and skip the label echo when it points at a control.
      if (el.tagName.toLowerCase() === "label" && el.control) return;
      const descriptor = describeElement(el);
      if (!descriptor) return;
      const step = { t: Date.now(), kind: "click", element: descriptor };
      const tag = descriptor.tag;
      if (tag === "a") {
        const href = el.getAttribute?.("href");
        if (href) step.url = sanitizeUrl(href);
      }
      pushStep(step);
    } catch {
      /* ignore */
    }
  }

  function onSubmit(event) {
    try {
      const form = event.target;
      if (!form || form.tagName?.toLowerCase() !== "form") return;
      pushStep({
        t: Date.now(),
        kind: "submit",
        method: cleanLabel(form.getAttribute?.("method") || "get", 10).toUpperCase(),
        url: sanitizeUrl(form.getAttribute?.("action") || w.location.href),
        element: describeElement(form),
      });
    } catch {
      /* ignore */
    }
  }

  // Focus / typing / change steps: descriptor only, values never read.
  // Typing is recorded once per field focus (and again after a long
  // pause), not per keystroke, so the trail stays readable.
  const typingSeen = new WeakMap(); // element -> last typing step time
  function isFormField(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    return (
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      el.isContentEditable === true
    );
  }

  function onFocusIn(event) {
    try {
      const el = event.target;
      if (!isFormField(el)) return;
      pushStep({ t: Date.now(), kind: "focus", element: describeElement(el) });
    } catch {
      /* ignore */
    }
  }

  function onInput(event) {
    try {
      const el = event.target;
      if (!isFormField(el)) return;
      const now = Date.now();
      const last = typingSeen.get(el) || 0;
      if (now - last < 10000) return;
      typingSeen.set(el, now);
      pushStep({ t: now, kind: "typing", element: describeElement(el) });
    } catch {
      /* ignore */
    }
  }

  function onChange(event) {
    try {
      const el = event.target;
      if (!isFormField(el)) return;
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute?.("type") || "").toLowerCase();
      // Text-like fields already produced a typing step; select /
      // checkbox / radio / file changes are the meaningful signal here.
      const isChoice =
        tag === "select" ||
        ["checkbox", "radio", "file", "range", "color", "date", "time"].includes(type);
      if (!isChoice) return;
      pushStep({ t: Date.now(), kind: "change", element: describeElement(el) });
    } catch {
      /* ignore */
    }
  }

  // SPA navigation: wrap history methods + popstate/hashchange. Full-page
  // navigation destroys this hook; the background worker re-arms it on
  // the new document and merges buffers across the boundary.
  let lastRecordedUrl = sanitizeUrl(w.location.href);
  function recordNavigation() {
    try {
      const url = sanitizeUrl(w.location.href);
      if (url === lastRecordedUrl) return;
      lastRecordedUrl = url;
      pushStep({ t: Date.now(), kind: "navigation", url });
    } catch {
      /* ignore */
    }
  }
  const originalPushState = w.history.pushState;
  const originalReplaceState = w.history.replaceState;
  w.history.pushState = function (...args) {
    const result = originalPushState.apply(this, args);
    recordNavigation();
    return result;
  };
  w.history.replaceState = function (...args) {
    const result = originalReplaceState.apply(this, args);
    recordNavigation();
    return result;
  };
  function onPopState() {
    recordNavigation();
  }
  w.addEventListener("click", onClick, true);
  w.addEventListener("submit", onSubmit, true);
  w.addEventListener("focusin", onFocusIn, true);
  w.addEventListener("input", onInput, true);
  w.addEventListener("change", onChange, true);
  w.addEventListener("popstate", onPopState);
  w.addEventListener("hashchange", onPopState);

  // ------------------------------------------------------------ restore
  function restore() {
    active = false;
    state.active = false;
    if (dormantTimer && typeof w.clearTimeout === "function") {
      w.clearTimeout(dormantTimer);
      dormantTimer = null;
    }
    if (pingTimer && typeof w.clearTimeout === "function") {
      w.clearTimeout(pingTimer);
      pingTimer = null;
    }
    w.removeEventListener("message", onActivateMessage);
    for (const [level, original] of Object.entries(originalConsole)) {
      w.console[level] = original;
    }
    w.removeEventListener("error", onWindowError, true);
    w.removeEventListener("unhandledrejection", onUnhandledRejection);
    w.removeEventListener("click", onClick, true);
    w.removeEventListener("submit", onSubmit, true);
    w.removeEventListener("focusin", onFocusIn, true);
    w.removeEventListener("input", onInput, true);
    w.removeEventListener("change", onChange, true);
    w.removeEventListener("popstate", onPopState);
    w.removeEventListener("hashchange", onPopState);
    w.history.pushState = originalPushState;
    w.history.replaceState = originalReplaceState;
    if (typeof originalFetch === "function") w.fetch = originalFetch;
    if (XHR && XHR.prototype && originalOpen) {
      XHR.prototype.open = originalOpen;
      XHR.prototype.send = originalSend;
    }
    delete w.__acEvidence;
    return true;
  }

  w.__acEvidence = state;

  // Manual-arm path: the worker seeded an activated init (with nonce)
  // before injecting, so recording starts immediately. Document_start
  // path: stay dormant — wrappers pass through, nothing buffers —
  // until the gate activates us; self-restore if that never happens
  // (non-recording tab), leaving the page exactly as found.
  if (init.activated === true) {
    activate(init);
  } else if (typeof w.setTimeout === "function") {
    dormantTimer = w.setTimeout(() => {
      dormantTimer = null;
      if (!active) restore();
    }, DORMANT_TIMEOUT_MS);
  }
})();
