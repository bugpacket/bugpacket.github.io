// BugPacket — evidence library (shared pure logic).
//
// Loaded three ways, no build step:
//   - background service worker: importScripts("evidence-lib.js")
//   - redaction editor page:     <script src="evidence-lib.js">
//   - Node tests:                require("../evidence-lib.js")
//
// Everything here is pure/local: URL sanitizing, Markdown issue summary,
// a minimal store-only ZIP writer, and ImageData pixelation for redaction.
// No network, no DOM access.

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.ACEvidence = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  // ------------------------------------------------------------ URL sanitize
  // Evidence bundles get pasted into tickets, so credentials must never ride
  // along. Query params with sensitive-looking names keep the name (useful
  // for debugging) but lose the value. Fragments are dropped entirely —
  // OAuth implicit flows put tokens there. The page-world hook
  // (evidence-hook.js) carries an identical copy because it must be
  // self-contained; keep the two in sync.
  // Param names are matched on word boundaries so "author" / "monkey"
  // survive while code/otp/pin/jwt/bearer/sid/auth/session/token/secret/
  // password/signature/key (OAuth codes, OTPs, session ids) are masked.
  const SENSITIVE_PARAM =
    /(^|[-_])(code|otp|pin|jwt|bearer|sid|sig|key|auth|session|token|secret|password|passwd|pwd|signature|credential|private|access|refresh|cookie)([-_]|$)|token|secret|password|api[-_]?key|session[-_]?id|csrf|xsrf|passphrase|credentials|private[-_]?key|access[-_]?key|auth[-_]?code|otp[-_]?code|pin[-_]?code|code[-_]?verifier/i;
  const REDACTED = "•••";

  // Token-like path segment: long, opaque, mixed letters+digits (reset
  // links, magic links, UUIDs). Plain long slugs without digits survive.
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

  // Scrub secrets out of free text (console messages, error strings)
  // before it can reach a bundle/Markdown/agent. Covers key=value and
  // "key": "value" pairs for sensitive keys, Authorization/Bearer/Basic
  // credentials, JWTs, known API-key prefixes, embedded URLs (routed
  // through sanitizeUrl), and long opaque tokens.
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

  function sanitizeUrl(rawUrl, baseUrl) {
    if (!rawUrl) return "";
    let u;
    try {
      u = new URL(String(rawUrl), baseUrl || undefined);
    } catch {
      // Unparseable (e.g. a blob: or data: URL) — keep only the scheme so
      // nothing sensitive leaks through a URL we don't understand.
      const scheme = String(rawUrl).split(":")[0];
      return /^[a-z][a-z0-9+.-]*$/i.test(scheme) ? `${scheme}:…` : "(invalid URL)";
    }
    if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "ws:" && u.protocol !== "wss:") {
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
    if (out.length <= 500) return out;
    let cut = out.slice(0, 500);
    // Never leave a lone surrogate at the cut (breaks encoders downstream).
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    return cut + "…";
  }

  // ------------------------------------------------------------- formatting
  function formatTime(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, "0");
    return (
      `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
      `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    );
  }

  function formatConsoleText(entries) {
    if (!entries || !entries.length) return "(no console entries captured)\n";
    return (
      entries
        .map((e) => `[${formatTime(e.t)}] ${String(e.level).toUpperCase().padEnd(5)} ${scrubSecrets(e.message)}`)
        .join("\n") + "\n"
    );
  }

  function formatNetworkText(entries) {
    if (!entries || !entries.length) return "(no network entries captured)\n";
    return (
      entries
        .map((e) => {
          const status = e.status ? String(e.status) : "FAILED";
          const err = e.error ? ` (${scrubSecrets(e.error)})` : "";
          return `[${formatTime(e.t)}] ${e.method} ${status} ${e.durationMs}ms ${sanitizeUrl(e.url)}${err}`;
        })
        .join("\n") + "\n"
    );
  }

  function isFailedRequest(e) {
    return !e || !e.status || e.status >= 400;
  }

  // Analytics / ads beacons fail all the time (ad blockers, consent
  // tools) and say nothing about the bug. In the Markdown summary they
  // collapse into one noise line; the bundle still lists everything.
  const TRACKER_HOSTS = [
    "google-analytics.com",
    "analytics.google.com",
    "googletagmanager.com",
    "doubleclick.net",
    "googlesyndication.com",
    "googleadservices.com",
    "connect.facebook.net",
    "bat.bing.com",
    "clarity.ms",
    "hotjar.com",
    "segment.io",
    "segment.com",
    "mixpanel.com",
    "amplitude.com",
    "fullstory.com",
    "mouseflow.com",
    "quantserve.com",
    "scorecardresearch.com",
    "adnxs.com",
    "criteo.com",
    "taboola.com",
    "outbrain.com",
  ];
  const TRACKER_PATH = /(\/(g|j)\/collect|\/rmkt\/collect|\/ccm\/collect|\/pagead\/|\/tr\?|\/collect\?)/;

  function isTrackerRequest(e) {
    try {
      const u = new URL(e.url);
      const host = u.hostname.toLowerCase();
      if (TRACKER_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
        return true;
      }
      // Google's own collect endpoints live on www.google.com.
      if ((host === "www.google.com" || host === "google.com") &&
          TRACKER_PATH.test(u.pathname)) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }


  // ------------------------------------------------------------ step trail
  // Recorded user actions (clicks, SPA navigation, form submits) captured
  // by evidence-hook.js while evidence mode is on. The hook never reads
  // input values; normalization here is defense-in-depth: every string is
  // trimmed, length-capped, and scrubbed for email / token-like content
  // before it can reach a bundle, Markdown, or the agent bridge.
  const MAX_STEPS = 100;

  function scrubStepText(value, maxLength = 80) {
    let text = scrubSecrets(cleanText(value, 500)).replace(/\s+/g, " ");
    text = text.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]");
    // Long opaque tokens (session ids, JWTs, hex/base64 blobs).
    text = text.replace(/\b[A-Za-z0-9_-]{24,}\b/g, "[token]");
    // Card / phone-like digit runs.
    text = text.replace(/\b\d[\d -]{7,}\d\b/g, "[number]");
    return text.slice(0, maxLength);
  }

  function normalizeStepElement(element) {
    if (!element || typeof element !== "object") return null;
    const classes = Array.isArray(element.classes)
      ? element.classes
          .map((c) => scrubStepText(c, 40).replace(/\s+/g, ""))
          .filter(Boolean)
          .slice(0, 3)
      : [];
    const out = {
      tag: scrubStepText(element.tag, 30).toLowerCase(),
      role: scrubStepText(element.role, 40).toLowerCase(),
      name: scrubStepText(element.name, 80),
      id: scrubStepText(element.id, 60).replace(/\s+/g, ""),
      classes,
    };
    if (element.inputType) out.inputType = scrubStepText(element.inputType, 30).toLowerCase();
    return out.tag || out.name ? out : null;
  }

  function normalizeSteps(steps) {
    if (!Array.isArray(steps)) return [];
    const out = [];
    for (const raw of steps.slice(-MAX_STEPS)) {
      if (!raw || typeof raw !== "object") continue;
      const kind = ["click", "navigation", "submit", "focus", "typing", "change"].includes(raw.kind)
        ? raw.kind
        : "click";
      const t = Number(raw.t);
      const step = {
        t: Number.isFinite(t) && t > 0 ? Math.round(t) : 0,
        kind,
        label: scrubStepText(raw.label, 160),
      };
      if (raw.id) step.id = scrubStepText(raw.id, 120).replace(/\s+/g, "");
      const element = normalizeStepElement(raw.element);
      if (element) step.element = element;
      if (raw.url) step.url = sanitizeUrl(raw.url);
      if (raw.frameUrl) step.frameUrl = sanitizeUrl(raw.frameUrl);
      if (raw.boundary) step.boundary = true;
      if (raw.method) step.method = scrubStepText(raw.method, 10).toUpperCase();
      if (!step.label && !step.element && !step.url) continue;
      out.push(step);
    }
    return out;
  }

  function describeStepElement(element) {
    if (!element) return "";
    let desc = element.tag || "element";
    if (element.inputType) desc += `[type=${element.inputType}]`;
    if (element.id) desc += `#${element.id}`;
    else if (element.classes?.length) desc += `.${element.classes[0]}`;
    if (element.role && element.role !== element.tag) desc += ` (${element.role})`;
    if (element.name) desc += ` "${element.name}"`;
    return desc;
  }

  function stepLabel(step) {
    if (step.kind === "navigation") {
      return step.label || `Navigated to ${step.url || "(page)"}`;
    }
    if (step.kind === "focus" || step.kind === "typing" || step.kind === "change") {
      const desc = describeStepElement(step.element);
      const verb =
        step.kind === "focus" ? "Focused" : step.kind === "typing" ? "Typed in" : "Changed";
      const suffix = step.kind === "typing" ? " (value not recorded)" : "";
      return step.label || `${verb} ${desc || "field"}${suffix}`;
    }
    if (step.kind === "submit") {
      const form = describeStepElement(step.element);
      const where = step.url ? ` to ${step.url}` : "";
      const method = step.method ? `${step.method} ` : "";
      return step.label || `Submitted ${method}form${form ? ` ${form}` : ""}${where}`;
    }
    const desc = describeStepElement(step.element);
    return step.label || (desc ? `Clicked ${desc}` : "Clicked");
  }

  function formatRelativeTime(ts, baseTs) {
    if (!Number.isFinite(ts) || !Number.isFinite(baseTs) || ts < baseTs) {
      return "+0.0s";
    }
    const seconds = (ts - baseTs) / 1000;
    if (seconds < 59.95) return `+${seconds.toFixed(1)}s`;
    const total = Math.round(seconds);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `+${m}m${String(s).padStart(2, "0")}s`;
  }

  // Numbered recorded-steps lines with relative times. baseTs is when
  // evidence mode was enabled (falls back to the first step).
  function formatRecordedSteps(steps, baseTs, maxSteps) {
    const normalized = normalizeSteps(steps);
    const limit =
      maxSteps === undefined
        ? normalized.length
        : Math.max(0, Math.floor(Number(maxSteps) || 0));
    // slice(-0) is slice(0) — a 0 limit must show no steps, not all.
    const shown =
      limit >= normalized.length
        ? normalized
        : limit === 0
          ? []
          : normalized.slice(-limit);
    const base = baseTs || shown[0]?.t || 0;
    const lines = shown.map(
      (step, i) => `${i + 1}. [${formatRelativeTime(step.t, base)}] ${stepLabel(step)}`
    );
    if (shown.length < normalized.length) {
      lines.push(`… and ${normalized.length - shown.length} earlier steps (see bundle)`);
    }
    return lines;
  }

  function formatStepsText(steps, baseTs) {
    const normalized = normalizeSteps(steps);
    if (!normalized.length) return "(no steps recorded)\n";
    const base = baseTs || normalized[0].t;
    return (
      normalized
        .map(
          (step) =>
            `[${formatTime(step.t)}] ${formatRelativeTime(step.t, base)} ` +
            `${step.kind.toUpperCase().padEnd(10)} ${stepLabel(step)}`
        )
        .join("\n") + "\n"
    );
  }

  // Merge evidence buffers from page probes, frame hooks, and the
  // persisted tab session. Entries carry stable ids from the hook, so
  // re-probing the same page (or merging after a reload) never duplicates
  // them. Legacy entries without ids fall back to a content signature.
  const MAX_CONSOLE_ENTRIES = 200;
  const MAX_NETWORK_ENTRIES = 200;

  function normalizeConsoleEntry(entry) {
    if (!entry || typeof entry !== "object") return null;
    const message = scrubSecrets(cleanText(entry.message, 2000));
    if (!message) return null;
    const rawT = Number(entry.t);
    const out = {
      // Drop implausible future timestamps (spoofed/tampered entries).
      t:
        Number.isFinite(rawT) && rawT > 0 && rawT <= Date.now() + 60000
          ? Math.round(rawT)
          : 0,
      level: ["log", "info", "warn", "error", "debug"].includes(
        String(entry.level || "").toLowerCase()
      )
        ? String(entry.level).toLowerCase()
        : "log",
      message,
    };
    if (entry.id) out.id = scrubStepText(entry.id, 120).replace(/\s+/g, "");
    if (entry.frameUrl) out.frameUrl = sanitizeUrl(entry.frameUrl);
    return out;
  }

  function normalizeNetworkEntry(entry) {
    if (!entry || typeof entry !== "object") return null;
    const out = {
      t: Number.isFinite(Number(entry.t)) ? Math.round(Number(entry.t)) : 0,
      method:
        scrubStepText(entry.method || "GET", 10)
          .toUpperCase()
          .replace(/[^A-Z]/g, "")
          .slice(0, 10) || "GET",
      url: sanitizeUrl(entry.url || ""),
      status: Math.max(0, Math.floor(Number(entry.status) || 0)),
      durationMs: Math.max(0, Math.round(Number(entry.durationMs) || 0)),
    };
    if (entry.error) out.error = scrubSecrets(cleanText(entry.error, 300));
    if (entry.id) out.id = scrubStepText(entry.id, 120).replace(/\s+/g, "");
    if (entry.frameUrl) out.frameUrl = sanitizeUrl(entry.frameUrl);
    return out.url ? out : null;
  }

  function mergeEntryLists(existing, incoming, normalize, cap) {
    const byKey = new Map();
    const lists = [existing, incoming].filter(Array.isArray);
    for (const raw of lists.flat()) {
      const entry = normalize(raw);
      if (!entry) continue;
      const key = entry.id || JSON.stringify(entry);
      if (!byKey.has(key)) byKey.set(key, entry);
    }
    return [...byKey.values()]
      .sort((a, b) => a.t - b.t)
      .slice(-cap);
  }

  function mergeEvidenceBuffers(existing, incoming) {
    const a = existing || {};
    const b = incoming || {};
    return {
      console: mergeEntryLists(a.console, b.console, normalizeConsoleEntry, MAX_CONSOLE_ENTRIES),
      network: mergeEntryLists(a.network, b.network, normalizeNetworkEntry, MAX_NETWORK_ENTRIES),
      steps: mergeEntryLists(a.steps, b.steps, (step) => normalizeSteps([step])[0] || null, MAX_STEPS),
    };
  }

  // ---------------------------------------------------------- report form
  function cleanText(value, maxLength = 10000) {
    return String(value || "")
      .replace(/\r\n?/g, "\n")
      .trim()
      .slice(0, maxLength);
  }

  // Page titles / environment strings land on single Markdown lines;
  // collapse embedded newlines so a hostile title cannot inject headings.
  function singleLine(value, maxLength = 300) {
    return cleanText(value, maxLength).replace(/\s*\n\s*/g, " ");
  }

  function normalizeReport(report) {
    const source = report && typeof report === "object" ? report : {};
    return {
      title: cleanText(source.title, 300).replace(/\s*\n\s*/g, " "),
      steps: cleanText(source.steps, 10000),
      expected: cleanText(source.expected, 5000),
      actual: cleanText(source.actual, 5000),
    };
  }

  function hasReportContent(report) {
    const r = normalizeReport(report);
    return !!(r.title || r.steps || r.expected || r.actual);
  }

  // Draft origin is origin+path only (never query/fragment, which can
  // carry tokens) so the popup can warn when a draft was written for a
  // different page than the one now open in the tab.
  function reportOrigin(url) {
    try {
      const parsed = new URL(String(url || ""));
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
      const pathname = parsed.pathname
        .split("/")
        .map((segment) => (isTokenLikeSegment(segment) ? REDACTED : segment))
        .join("/");
      return `${parsed.origin}${pathname}`;
    } catch {
      return "";
    }
  }

  function normalizeReportDraft(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    // Current shape: {report, origin, createdAt, updatedAt}. Legacy shape
    // was the report fields at top level.
    const report = normalizeReport(source.report || source);
    const createdAt = Number(source.createdAt) || null;
    const updatedAt = Number(source.updatedAt) || createdAt;
    return {
      report,
      origin: reportOrigin(source.origin || ""),
      createdAt,
      updatedAt,
    };
  }

  // ---------------------------------------------------------- environment
  function parseUserAgent(userAgent, userAgentData) {
    const ua = String(userAgent || "");
    const brands = Array.isArray(userAgentData?.brands) ? userAgentData.brands : [];
    const brand = (pattern) =>
      brands.find((b) => b && pattern.test(String(b.brand || ""))) || null;

    let browser = "";
    let browserVersion = "";
    const edge = ua.match(/Edg(?:A|iOS)?\/([\d.]+)/);
    const opera = ua.match(/OPR\/([\d.]+)/);
    // Chromium derivatives carry a Chrome/ token too; match them first
    // or every Samsung/Vivaldi/Whale user is misreported as Chrome.
    const derivative = ua.match(
      /(SamsungBrowser|Vivaldi|Whale|YaBrowser)\/([\d.]+)/
    );
    const chrome = ua.match(/(?:Chrome|Chromium|CriOS)\/([\d.]+)/);
    const firefox = ua.match(/(?:Firefox|FxiOS)\/([\d.]+)/);
    const safari = ua.match(/Version\/([\d.]+).*Safari\//);
    if (edge) {
      browser = "Microsoft Edge";
      browserVersion = edge[1];
    } else if (opera) {
      browser = "Opera";
      browserVersion = opera[1];
    } else if (derivative) {
      browser = {
        SamsungBrowser: "Samsung Internet",
        Vivaldi: "Vivaldi",
        Whale: "Naver Whale",
        YaBrowser: "Yandex Browser",
      }[derivative[1]];
      browserVersion = derivative[2];
    } else if (chrome) {
      const googleChrome = brand(/Google Chrome/i);
      const chromium = brand(/Chromium/i);
      browser = googleChrome ? "Google Chrome" : chromium ? "Chromium" : "Chrome";
      browserVersion = googleChrome?.version || chromium?.version || chrome[1];
    } else if (firefox) {
      browser = "Firefox";
      browserVersion = firefox[1];
    } else if (safari) {
      browser = "Safari";
      browserVersion = safari[1];
    }

    let os = singleLine(userAgentData?.platform, 80);
    if (!os) {
      const windows = ua.match(/Windows NT ([\d.]+)/);
      const mac = ua.match(/Mac OS X ([\d_]+)/);
      const android = ua.match(/Android ([\d.]+)/);
      const ios = ua.match(/(?:iPhone|iPad|iPod).*OS ([\d_]+)/);
      if (windows) os = `Windows NT ${windows[1]}`;
      else if (android) os = `Android ${android[1]}`;
      else if (ios) os = `iOS ${ios[1].replace(/_/g, ".")}`;
      else if (mac) os = `macOS ${mac[1].replace(/_/g, ".")}`;
      else if (/CrOS/.test(ua)) os = "ChromeOS";
      else if (/Linux/.test(ua)) os = "Linux";
    }

    return {
      browser,
      browserVersion,
      browserLabel: browser
        ? `${browser}${browserVersion ? ` ${browserVersion}` : ""}`
        : "",
      os,
      mobile: typeof userAgentData?.mobile === "boolean" ? userAgentData.mobile : null,
    };
  }

  function finiteNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function normalizeSize(size) {
    if (!size || typeof size !== "object") return null;
    const width = finiteNumber(size.width);
    const height = finiteNumber(size.height);
    return width && height ? { width: Math.round(width), height: Math.round(height) } : null;
  }

  function normalizeEnvironment(environment, meta = {}) {
    const env = environment && typeof environment === "object" ? environment : {};
    const userAgent = cleanText(env.userAgent || meta.userAgent, 1000);
    const parsed = parseUserAgent(userAgent, env.userAgentData);
    const connection =
      env.connection && typeof env.connection === "object"
        ? {
            effectiveType: singleLine(env.connection.effectiveType, 40),
            downlinkMbps: finiteNumber(env.connection.downlink),
            rttMs:
              Number.isFinite(Number(env.connection.rtt)) && Number(env.connection.rtt) >= 0
                ? Math.round(Number(env.connection.rtt))
                : null,
            saveData:
              typeof env.connection.saveData === "boolean" ? env.connection.saveData : null,
          }
        : null;
    const languages = Array.isArray(env.languages)
      ? env.languages.map((v) => singleLine(v, 40)).filter(Boolean).slice(0, 8)
      : [];

    return {
      browser: singleLine(env.browser, 80) || parsed.browser,
      browserVersion: singleLine(env.browserVersion, 40) || parsed.browserVersion,
      browserLabel:
        singleLine(env.browserLabel, 120) ||
        (singleLine(env.browser, 80)
          ? `${singleLine(env.browser, 80)}${
              singleLine(env.browserVersion, 40) ? ` ${singleLine(env.browserVersion, 40)}` : ""
            }`
          : parsed.browserLabel),
      os: singleLine(env.os, 100) || parsed.os,
      platform: singleLine(env.platform, 100),
      mobile: typeof env.mobile === "boolean" ? env.mobile : parsed.mobile,
      userAgent,
      timezone: singleLine(env.timezone, 100),
      language: singleLine(env.language, 40),
      languages,
      screen: normalizeSize(env.screen),
      availableScreen: normalizeSize(env.availableScreen),
      viewport: normalizeSize(env.viewport || meta.viewport),
      devicePixelRatio: finiteNumber(env.devicePixelRatio || meta.devicePixelRatio),
      connection:
        connection &&
        (connection.effectiveType ||
          connection.downlinkMbps ||
          connection.rttMs !== null ||
          connection.saveData !== null)
          ? connection
          : null,
    };
  }

  function formatSize(size) {
    return size ? `${size.width}×${size.height}` : "";
  }

  function formatConnection(connection) {
    if (!connection) return "";
    const parts = [];
    if (connection.effectiveType) parts.push(connection.effectiveType);
    if (connection.downlinkMbps) parts.push(`~${connection.downlinkMbps} Mbps downlink`);
    if (connection.rttMs !== null && connection.rttMs !== undefined) {
      parts.push(`${connection.rttMs} ms RTT`);
    }
    if (connection.saveData) parts.push("Data Saver on");
    return parts.join(", ");
  }

  function formatEnvironmentLines(environment, meta = {}) {
    // Markdown keeps only the four lines a developer scans first; the
    // full environment (screen, language, connection, UA) stays in
    // evidence.json.
    const env = normalizeEnvironment(environment, meta);
    const lines = [];
    if (env.browserLabel) lines.push(`- **Browser:** ${env.browserLabel}`);
    if (env.os) lines.push(`- **OS:** ${env.os}`);
    if (env.viewport) {
      lines.push(
        `- **Viewport:** ${formatSize(env.viewport)}` +
          (env.devicePixelRatio ? ` @${env.devicePixelRatio}x` : "")
      );
    } else if (env.devicePixelRatio) {
      lines.push(`- **Device pixel ratio:** ${env.devicePixelRatio}x`);
    }
    if (env.timezone) lines.push(`- **Time zone:** ${env.timezone}`);
    return lines;
  }

  function formatSteps(steps) {
    const text = cleanText(steps, 10000);
    if (!text) return ["(no manual steps entered)"];
    const rawLines = text.split("\n").map((line) => line.trim()).filter(Boolean);
    const alreadyNumbered = rawLines.every((line) => /^\d+[.)]\s+/.test(line));
    if (alreadyNumbered) return rawLines;
    // Preserve a deliberately formatted multi-line block (bullets, code,
    // indented detail) instead of flattening it into numbered items.
    if (rawLines.some((line) => /^([-*+]|```|>)/.test(line))) return text.split("\n");
    return rawLines.map((line, index) => `${index + 1}. ${line}`);
  }

  function truncateLogMessage(message, maxLength) {
    const text = String(message || "");
    if (!maxLength || text.length <= maxLength) return text;
    return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
  }

  // A log line containing ``` would close a fixed fence and inject
  // arbitrary Markdown into the ticket; size the fence past the longest
  // backtick run in the block.
  function codeFence(blockLines) {
    let longest = 0;
    for (const line of blockLines) {
      for (const run of String(line).match(/`+/g) || []) {
        longest = Math.max(longest, run.length);
      }
    }
    return "`".repeat(Math.max(3, longest + 1));
  }

  // ------------------------------------------------------- Markdown summary
  // Issue-ready summary for Jira / Linear / GitHub paste.
  // meta: {title, url, capturedAt, userAgent, viewport:{width,height},
  //        devicePixelRatio, environment, report, evidenceEnabled,
  //        evidenceEnabledAt, screenshotNote}
  // logs: {console: [...], network: [...], steps: [...]}
  // options: {includeHeading, maxLogEntries, maxLogMessageLength,
  //           maxRecordedSteps, attachmentNote, truncatedNote}
  function buildMarkdown(meta, logs, options = {}) {
    meta = meta && typeof meta === "object" ? meta : {};
    options = options && typeof options === "object" ? options : {};
    const consoleEntries = (Array.isArray(logs?.console) ? logs.console : [])
      .map(normalizeConsoleEntry)
      .filter(Boolean);
    const networkEntries = (Array.isArray(logs?.network) ? logs.network : [])
      .map(normalizeNetworkEntry)
      .filter(Boolean);
    const recordedSteps = normalizeSteps(logs?.steps);
    const errors = consoleEntries.filter((e) => e.level === "error");
    const warnings = consoleEntries.filter((e) => e.level === "warn");
    const failed = networkEntries.filter(isFailedRequest);
    const report = normalizeReport(meta.report);
    const maxLogEntries =
      options.maxLogEntries === undefined
        ? 20
        : Math.max(0, Math.floor(Number(options.maxLogEntries) || 0));
    const maxLogMessageLength = options.maxLogMessageLength || 0;

    const lines = [];
    if (options.includeHeading !== false) {
      lines.push(
        `## Bug report: ${report.title || singleLine(meta.title, 300) || "(untitled page)"}`
      );
      lines.push("");
    }
    if (report.title && meta.title && report.title !== meta.title) {
      lines.push(`- **Page:** ${singleLine(meta.title, 300)}`);
    }
    lines.push(`- **URL:** ${sanitizeUrl(meta.url || "")}`);
    lines.push(`- **Captured:** ${formatTime(meta.capturedAt)} (local time)`);
    lines.push(...formatEnvironmentLines(meta.environment, meta));
    if (meta.screenshotNote) {
      lines.push(`- **Screenshot:** ${singleLine(meta.screenshotNote, 300)}`);
    }
    lines.push("");
    lines.push("### Steps to reproduce");
    lines.push("");
    if (report.steps) {
      // Manual steps first, exactly as the user wrote them; the recorded
      // trail follows under its own heading and never overwrites them.
      lines.push(...formatSteps(report.steps));
      lines.push("");
      if (recordedSteps.length) {
        lines.push("### Recorded steps (click trail)");
        lines.push("");
        lines.push(
          ...formatRecordedSteps(
            recordedSteps,
            meta.evidenceEnabledAt,
            options.maxRecordedSteps
          )
        );
        lines.push("");
      }
    } else if (recordedSteps.length) {
      lines.push(
        ...formatRecordedSteps(
          recordedSteps,
          meta.evidenceEnabledAt,
          options.maxRecordedSteps
        )
      );
      lines.push("");
    } else {
      lines.push(...formatSteps(report.steps));
      lines.push("");
    }
    if (report.expected) {
      lines.push("### Expected result", "", report.expected, "");
    }
    if (report.actual) {
      lines.push("### Actual result", "", report.actual, "");
    }
    if (meta.crossOriginIframeCount > 0) {
      lines.push(
        `> Note: this page contains ${meta.crossOriginIframeCount} cross-origin ` +
          `iframe(s). Their pixels appear in screenshots, but their console, ` +
          `network, and steps can't be recorded from the top page.`
      );
      lines.push("");
    }

    if (!meta.evidenceEnabled) {
      lines.push(
        "> Note: evidence mode was not enabled before reproducing, so no " +
          "console/network logs were captured. Enable evidence mode, " +
          "reproduce again, and re-export for full logs."
      );
      lines.push("");
    } else {
      if (meta.evidenceEnabledAt) {
        lines.push(
          `> Console/network logs and recorded steps captured from ${formatTime(meta.evidenceEnabledAt)} ` +
            `(when evidence mode was enabled) to ${formatTime(meta.capturedAt)}. ` +
            `Request/response bodies, headers, and typed input values are never recorded.`
        );
        lines.push("");
      }

      const consoleIssues = consoleEntries
        .filter((e) => e.level === "error" || e.level === "warn")
        .sort((a, b) => a.t - b.t);
      lines.push(
        `### Console errors and warnings (${errors.length} errors, ${warnings.length} warnings)`
      );
      lines.push("");
      if (consoleIssues.length && maxLogEntries > 0) {
        const block = consoleIssues
          .slice(-maxLogEntries)
          .map(
            (e) =>
              `[${formatTime(e.t)}] ${String(e.level).toUpperCase()} ` +
              truncateLogMessage(e.message, maxLogMessageLength)
          );
        if (consoleIssues.length > maxLogEntries) {
          block.push(
            `… and ${consoleIssues.length - maxLogEntries} earlier entries (see bundle)`
          );
        }
        const fence = codeFence(block);
        lines.push(`${fence}text`, ...block, fence);
      } else if (consoleIssues.length) {
        lines.push("Console errors/warnings were captured; see the attached evidence bundle for details.");
      } else {
        lines.push("No console errors or warnings captured.");
      }
      lines.push("");

      const realFailed = failed.filter((e) => !isTrackerRequest(e));
      const trackerFailed = failed.length - realFailed.length;
      lines.push(`### Failed requests (${failed.length} of ${networkEntries.length})`);
      lines.push("");
      if (realFailed.length && maxLogEntries > 0) {
        const block = realFailed
          .slice(-maxLogEntries)
          .map((e) => {
            const status = e.status ? String(e.status) : "FAILED";
            return truncateLogMessage(
              `${e.method} ${status} ${e.durationMs}ms ${e.url}${e.error ? ` (${e.error})` : ""}`,
              maxLogMessageLength
            );
          });
        if (realFailed.length > maxLogEntries) {
          block.push(`… and ${realFailed.length - maxLogEntries} earlier failures (see bundle)`);
        }
        const fence = codeFence(block);
        lines.push(`${fence}text`, ...block, fence);
      } else if (realFailed.length) {
        lines.push("Failed requests were captured; see the attached evidence bundle for details.");
      } else if (!trackerFailed) {
        lines.push("No failed requests captured.");
      }
      if (trackerFailed) {
        lines.push(
          `_${trackerFailed} analytics/ads request(s) also failed — ` +
            `hidden as noise; full list in the bundle._`
        );
      }
      lines.push("");

      lines.push(
        `### Log summary`,
        "",
        `- Console: ${consoleEntries.length} entries (${errors.length} errors, ${warnings.length} warnings)`,
        `- Network: ${networkEntries.length} requests (${failed.length} failed)`,
        `- Recorded steps: ${recordedSteps.length}`,
        ""
      );
    }

    if (meta.accessibility?.markdown) {
      lines.push(String(meta.accessibility.markdown).trimEnd());
      lines.push("");
    }

    if (meta.visualDiff?.markdown) {
      lines.push(String(meta.visualDiff.markdown).trimEnd());
      lines.push("");
    }
    if (meta.pageChecks?.markdown) {
      lines.push(String(meta.pageChecks.markdown).trimEnd());
      lines.push("");
    }

    if (options.truncatedNote) {
      lines.push(`> ${options.truncatedNote}`);
      lines.push("");
    }
    if (options.attachmentNote) {
      lines.push(`> ${options.attachmentNote}`);
      lines.push("");
    }

    lines.push("---");
    lines.push("_Captured locally with BugPacket. Nothing was uploaded._");
    lines.push("");
    return lines.join("\n");
  }

  // -------------------------------------------------------- tracker handoff
  // Prefilled new-issue URLs only: no API tokens, no extra permissions.
  // Settings are user-entered and stored locally by the popup.
  function normalizeTrackerSettings(settings) {
    const source = settings && typeof settings === "object" ? settings : {};
    let githubRepo = cleanText(source.githubRepo, 300)
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/^github\.com\//i, "")
      .replace(/\.git$/i, "")
      .replace(/^\/+|\/+$/g, "");
    if (githubRepo.includes("/issues")) githubRepo = githubRepo.split("/issues")[0];
    return {
      githubRepo,
      linearTeam: cleanText(source.linearTeam, 120).replace(/^\/+|\/+$/g, ""),
      jiraBaseUrl: cleanText(source.jiraBaseUrl, 500).replace(/\/+$/, ""),
      jiraProject: cleanText(source.jiraProject, 80).replace(/\s+/g, ""),
      jiraIssueType: cleanText(source.jiraIssueType, 40).replace(/\s+/g, ""),
    };
  }

  function trackerTitle(meta) {
    const report = normalizeReport(meta.report);
    const title = report.title || singleLine(meta.title, 300) || "Bug report";
    if (title.length <= 180) return title;
    let cut = title.slice(0, 179);
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    return `${cut}…`;
  }

  function trackerBaseUrl(tracker, settings) {
    const s = normalizeTrackerSettings(settings);
    if (tracker === "github") {
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s.githubRepo)) {
        throw new Error("Enter a GitHub repository as owner/repo in tracker settings.");
      }
      const [owner, repo] = s.githubRepo.split("/").map(encodeURIComponent);
      return {
        base: `https://github.com/${owner}/${repo}/issues/new`,
        titleParam: "title",
        bodyParam: "body",
        settings: s,
      };
    }
    if (tracker === "linear") {
      // Linear documents linear.app/new and linear.app/team/<team>/new with
      // title/description/team query parameters.
      const base = s.linearTeam
        ? `https://linear.app/team/${encodeURIComponent(s.linearTeam)}/new`
        : "https://linear.app/new";
      return { base, titleParam: "title", bodyParam: "description", settings: s };
    }
    if (tracker === "jira") {
      if (!s.jiraBaseUrl || !s.jiraProject) {
        throw new Error("Enter your Jira base URL and project key or ID in tracker settings.");
      }
      let parsed;
      try {
        parsed = new URL(
          /^https?:\/\//i.test(s.jiraBaseUrl) ? s.jiraBaseUrl : `https://${s.jiraBaseUrl}`
        );
      } catch {
        throw new Error("Enter a valid Jira base URL, such as https://your-team.atlassian.net.");
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("Jira base URL must start with https:// or http://.");
      }
      const basePath = parsed.pathname.replace(/\/+$/, "");
      return {
        base: `${parsed.origin}${basePath}/secure/CreateIssueDetails!init.jspa`,
        titleParam: "summary",
        bodyParam: "description",
        settings: s,
      };
    }
    throw new Error(`Unknown tracker: ${tracker}`);
  }

  function buildTrackerUrlWithBody(tracker, settings, title, body) {
    const target = trackerBaseUrl(tracker, settings);
    const params = new URLSearchParams();
    const s = target.settings;
    if (tracker === "jira") {
      // Jira's legacy create-link endpoint wants the numeric project ID in
      // `pid`. A project key is accepted in settings for convenience and
      // passed as projectKey, but some instances won't preselect it; the
      // summary/description still prefill and the user picks the project.
      if (/^\d+$/.test(s.jiraProject)) params.set("pid", s.jiraProject);
      else params.set("projectKey", s.jiraProject);
      if (/^\d+$/.test(s.jiraIssueType)) params.set("issuetype", s.jiraIssueType);
    }
    if (tracker === "linear" && s.linearTeam) params.set("team", s.linearTeam);
    params.set(target.titleParam, title);
    params.set(target.bodyParam, body);
    return `${target.base}?${params.toString()}`;
  }

  // Builds a prefilled tracker URL, shrinking the log sections first when
  // the encoded URL would exceed maxUrlLength. The full Markdown is always
  // returned so the popup can copy it to the clipboard as a fallback.
  function buildTrackerIssue({ tracker, settings, meta, logs, maxUrlLength = 7000 }) {
    const title = trackerTitle(meta);
    const attachmentNote = meta.hasScreenshot
      ? "Attach the prepared screenshot (and evidence bundle .zip if you " +
        "exported one) manually — tracker URLs can't carry file attachments."
      : "Attach a screenshot manually if you have one — tracker URLs " +
        "can't carry file attachments.";
    const fullMarkdown = buildMarkdown(meta, logs, { attachmentNote });
    const attempts = [
      { maxLogEntries: 20, maxLogMessageLength: 0, maxRecordedSteps: 100, truncatedNote: "" },
      {
        maxLogEntries: 10,
        maxLogMessageLength: 500,
        maxRecordedSteps: 50,
        truncatedNote:
          "Log details were shortened to fit this tracker URL. Full evidence " +
          "is in the full Markdown copied to your clipboard / evidence bundle if exported.",
      },
      {
        maxLogEntries: 5,
        maxLogMessageLength: 300,
        maxRecordedSteps: 25,
        truncatedNote:
          "Log details were shortened to fit this tracker URL. Full evidence " +
          "is in the full Markdown copied to your clipboard / evidence bundle if exported.",
      },
      {
        maxLogEntries: 2,
        maxLogMessageLength: 180,
        maxRecordedSteps: 10,
        truncatedNote:
          "Log details were shortened to fit this tracker URL. Full evidence " +
          "is in the full Markdown copied to your clipboard / evidence bundle if exported.",
      },
      {
        maxLogEntries: 0,
        maxLogMessageLength: 120,
        maxRecordedSteps: 0,
        truncatedNote:
          "Console/network log details were omitted to fit this tracker URL. " +
          "Full evidence is in the full Markdown copied to your clipboard / evidence bundle if exported.",
      },
    ];

    let body = "";
    let url = "";
    let truncated = false;
    for (let i = 0; i < attempts.length; i++) {
      body = buildMarkdown(meta, logs, {
        includeHeading: false,
        attachmentNote,
        ...attempts[i],
      });
      url = buildTrackerUrlWithBody(tracker, settings, title, body);
      truncated = i > 0;
      if (url.length <= maxUrlLength) break;
    }

    if (url.length > maxUrlLength) {
      // Last resort: keep the report/environment head of the body and cut
      // the tail at a line boundary. The clipboard copy remains complete.
      const note =
        "\n\n> This description was truncated to fit the tracker URL. " +
        "Full evidence is in the evidence bundle if exported, and the " +
        "complete Markdown was copied to your clipboard.\n";
      let low = 0;
      let high = body.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        const candidateBody = `${body.slice(0, mid).replace(/\n[^\n]*$/, "")}${note}`;
        const candidateUrl = buildTrackerUrlWithBody(tracker, settings, title, candidateBody);
        if (candidateUrl.length <= maxUrlLength) low = mid;
        else high = mid - 1;
      }
      body = `${body.slice(0, low).replace(/\n[^\n]*$/, "")}${note}`;
      url = buildTrackerUrlWithBody(tracker, settings, title, body);
      truncated = true;
    }

    return {
      tracker,
      title,
      body,
      fullMarkdown,
      url,
      urlLength: url.length,
      truncated,
      warning: truncated
        ? "The tracker description was shortened to fit the URL. Full Markdown copied to clipboard — attach a screenshot/bundle manually if you have one."
        : "Full Markdown copied to clipboard — attach a screenshot manually if you have one.",
    };
  }


  // -------------------------------------------------------- agent package
  // Package pushed to the local MCP bridge (bugpacket-mcp) so a local AI
  // agent can read the latest evidence. Screenshot rides as base64 with a
  // hard size guard: oversized screenshots are omitted with a reason
  // instead of blowing up the WebSocket frame / agent context.
  const MAX_SCREENSHOT_BASE64_CHARS = 8 * 1024 * 1024; // ~6 MB PNG

  function buildAgentPackage({ meta, logs, markdown, screenshotDataUrl, source } = {}) {
    meta = meta && typeof meta === "object" ? meta : {};
    const consoleEntries = (Array.isArray(logs?.console) ? logs.console : [])
      .map(normalizeConsoleEntry)
      .filter(Boolean);
    const networkEntries = (Array.isArray(logs?.network) ? logs.network : [])
      .map(normalizeNetworkEntry)
      .filter(Boolean);
    const steps = normalizeSteps(logs?.steps);
    let screenshot = null;
    let screenshotOmittedReason = "";
    if (typeof screenshotDataUrl === "string" && screenshotDataUrl) {
      const comma = screenshotDataUrl.indexOf(",");
      const base64 = comma >= 0 ? screenshotDataUrl.slice(comma + 1) : "";
      if (!base64) {
        screenshotOmittedReason = "screenshot data was empty";
      } else if (base64.length > MAX_SCREENSHOT_BASE64_CHARS) {
        screenshotOmittedReason =
          `screenshot too large for agent bridge ` +
          `(${Math.round(base64.length / 1024)} KB base64, limit ` +
          `${Math.round(MAX_SCREENSHOT_BASE64_CHARS / 1024)} KB); ` +
          `use the exported evidence bundle instead`;
      } else {
        const mime = screenshotDataUrl.match(/^data:(image\/[a-z0-9.+-]+)[;,]/i);
        screenshot = {
          mimeType: mime ? mime[1].toLowerCase() : "image/png",
          dataBase64: base64,
          bytes: Math.floor((base64.length * 3) / 4),
        };
      }
    } else {
      screenshotOmittedReason = "no screenshot captured for this send";
    }
    return {
      kind: "bugpacket-evidence",
      version: 1,
      source: source || "send-to-agent",
      capturedAt: Number.isFinite(new Date(meta.capturedAt).getTime())
        ? new Date(meta.capturedAt).toISOString()
        : null,
      markdown: String(markdown || ""),
      metadata: {
        title: singleLine(meta.title, 300),
        url: sanitizeUrl(meta.url || ""),
        report: normalizeReport(meta.report),
        environment: meta.environment || null,
        viewport: meta.viewport || null,
        devicePixelRatio: meta.devicePixelRatio || null,
        evidenceMode: {
          enabled: !!meta.evidenceEnabled,
          enabledAt: meta.evidenceEnabledAt
            ? new Date(meta.evidenceEnabledAt).toISOString()
            : null,
        },
        accessibility: meta.accessibility || null,
        visualDiff: meta.visualDiff || null,
        pageChecks: meta.pageChecks || null,
        iframes: {
          total: meta.iframeCount || 0,
          sameOrigin: meta.sameOriginIframeCount || 0,
          crossOrigin: meta.crossOriginIframeCount || 0,
        },
        counts: {
          console: consoleEntries.length,
          network: networkEntries.length,
          steps: steps.length,
          consoleErrors: consoleEntries.filter((e) => e.level === "error").length,
          failedRequests: networkEntries.filter(isFailedRequest).length,
        },
        console: consoleEntries,
        network: networkEntries,
        steps,
      },
      screenshot,
      screenshotOmittedReason,
    };
  }

  // ------------------------------------------------------------ ZIP (store)
  // Minimal store-only (no compression) ZIP writer — enough for an evidence
  // bundle (the PNG inside is already compressed) with zero dependencies.
  const CRC_TABLE = (() => {
    const table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = -1;
    for (let i = 0; i < bytes.length; i++) {
      crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xff];
    }
    return (crc ^ -1) >>> 0;
  }

  function dosDateTime(date) {
    const time =
      ((date.getHours() & 0x1f) << 11) |
      ((date.getMinutes() & 0x3f) << 5) |
      ((Math.floor(date.getSeconds() / 2)) & 0x1f);
    const dosDate =
      (((Math.min(2107, Math.max(1980, date.getFullYear())) - 1980) & 0x7f) << 9) |
      (((date.getMonth() + 1) & 0x0f) << 5) |
      (date.getDate() & 0x1f);
    return { time, date: dosDate };
  }

  // files: [{name: "screenshot.png", data: Uint8Array}]
  // Returns Uint8Array of the complete .zip.
  function createZip(files, now = new Date()) {
    if (!Array.isArray(files)) throw new TypeError("createZip: files must be an array");
    const encoder = new TextEncoder();
    const { time, date } = dosDateTime(now);
    const chunks = [];
    const central = [];
    let offset = 0;

    const u16 = (v) => new Uint8Array([v & 0xff, (v >>> 8) & 0xff]);
    const u32 = (v) =>
      new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);

    for (const file of files) {
      const nameBytes = encoder.encode(file.name);
      const data =
        file.data instanceof Uint8Array
          ? file.data
          : typeof file.data === "string"
            ? encoder.encode(file.data)
            : new Uint8Array(file.data || []);
      const crc = crc32(data);

      // Local file header
      const local = [
        u32(0x04034b50), // signature
        u16(20), // version needed
        u16(0x0800), // flags: UTF-8 filenames
        u16(0), // method: store
        u16(time),
        u16(date),
        u32(crc),
        u32(data.length), // compressed size
        u32(data.length), // uncompressed size
        u16(nameBytes.length),
        u16(0), // extra length
        nameBytes,
        data,
      ];
      for (const part of local) {
        chunks.push(part);
        offset += part.length;
      }

      // Central directory entry (written after all local entries)
      central.push([
        u32(0x02014b50),
        u16(20), // version made by
        u16(20), // version needed
        u16(0x0800),
        u16(0),
        u16(time),
        u16(date),
        u32(crc),
        u32(data.length),
        u32(data.length),
        u16(nameBytes.length),
        u16(0), // extra
        u16(0), // comment
        u16(0), // disk number
        u16(0), // internal attrs
        u32(0), // external attrs
        u32(offset - data.length - nameBytes.length - 30), // local header offset
        nameBytes,
      ]);
    }

    const centralStart = offset;
    for (const entry of central) {
      for (const part of entry) {
        chunks.push(part);
        offset += part.length;
      }
    }
    const centralSize = offset - centralStart;

    chunks.push(
      u32(0x06054b50), // end of central directory
      u16(0), // disk
      u16(0), // central dir disk
      u16(files.length),
      u16(files.length),
      u32(centralSize),
      u32(centralStart),
      u16(0) // comment length
    );

    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const chunk of chunks) {
      out.set(chunk, pos);
      pos += chunk.length;
    }
    return out;
  }

  // ------------------------------------------------------------- pixelation
  // Pixelates a rectangle of RGBA pixel data in place by replacing each
  // blockSize×blockSize block with its average color. Works on a plain
  // Uint8ClampedArray so it is testable outside the browser; the editor
  // passes ImageData.data. rect is clamped to the image bounds.
  function pixelateImageData(data, width, height, rect, blockSize = 14) {
    if (
      !data ||
      !rect ||
      ![width, height, rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
      data.length < width * height * 4
    ) {
      return false;
    }
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(width, Math.ceil(rect.x + rect.width));
    const y1 = Math.min(height, Math.ceil(rect.y + rect.height));
    if (x1 <= x0 || y1 <= y0) return false;
    const block = Math.max(2, Math.floor(blockSize) || 2);

    for (let by = y0; by < y1; by += block) {
      for (let bx = x0; bx < x1; bx += block) {
        const ex = Math.min(bx + block, x1);
        const ey = Math.min(by + block, y1);
        let r = 0, g = 0, b = 0, a = 0, n = 0;
        for (let y = by; y < ey; y++) {
          let i = (y * width + bx) * 4;
          for (let x = bx; x < ex; x++, i += 4) {
            r += data[i];
            g += data[i + 1];
            b += data[i + 2];
            a += data[i + 3];
            n++;
          }
        }
        r = Math.round(r / n);
        g = Math.round(g / n);
        b = Math.round(b / n);
        a = Math.round(a / n);
        for (let y = by; y < ey; y++) {
          let i = (y * width + bx) * 4;
          for (let x = bx; x < ex; x++, i += 4) {
            data[i] = r;
            data[i + 1] = g;
            data[i + 2] = b;
            data[i + 3] = a;
          }
        }
      }
    }
    return true;
  }

  return {
    sanitizeUrl,
    scrubSecrets,
    formatTime,
    formatConsoleText,
    formatNetworkText,
    isFailedRequest,
    isTrackerRequest,
    normalizeReport,
    hasReportContent,
    reportOrigin,
    normalizeReportDraft,
    normalizeConsoleEntry,
    normalizeNetworkEntry,
    mergeEvidenceBuffers,
    scrubStepText,
    normalizeSteps,
    describeStepElement,
    stepLabel,
    formatRelativeTime,
    formatRecordedSteps,
    formatStepsText,
    parseUserAgent,
    normalizeEnvironment,
    formatEnvironmentLines,
    buildMarkdown,
    normalizeTrackerSettings,
    buildTrackerIssue,
    buildAgentPackage,
    MAX_SCREENSHOT_BASE64_CHARS,
    createZip,
    crc32,
    pixelateImageData,
  };
});
