// BugPacket — Pro licensing via Polar license keys.
//
// Loaded three ways, no build step:
//   - background service worker: importScripts("license.js")
//   - popup page:                <script src="license.js">
//   - Node tests:                require("../license.js")
//
// Checkout happens on Polar (single checkout link; monthly/yearly is
// chosen there). Polar emails the customer a license key; the user
// pastes it into the popup. Activation/validation/deactivation use
// Polar's unauthenticated customer-portal endpoints, which Polar
// documents as safe for public clients (desktop apps, plugins):
//   POST https://api.polar.sh/v1/customer-portal/license-keys/activate
//   POST https://api.polar.sh/v1/customer-portal/license-keys/validate
//   POST https://api.polar.sh/v1/customer-portal/license-keys/deactivate
// Every request carries only the license key + organization_id (plus
// label/activation_id where required). No evidence data is ever sent.
// See https://polar.sh/docs/features/benefits/validate-license-keys
//
// The benefit has Limit Activations = 3, so each install activates
// once and stores the returned activation id. Validation runs on
// popup open and before Pro actions; a previously verified license
// keeps working offline for a 7-day grace period.

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.BugPacketLicense = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const POLAR_ORGANIZATION_ID = "6c93a7cf-56e0-4836-87c3-daf0ffc273fb";
  const POLAR_CHECKOUT_URL =
    "https://buy.polar.sh/polar_cl_AaoXWzT6vnJuDRP7uRLPc3zdrof3XfRiwiEQL1b33g7";
  const POLAR_API_BASE = "https://api.polar.sh/v1/customer-portal/license-keys";

  // Feedback channel: public Tally form (live since 2026-12-14) is
  // primary; the popup button opens the URL. FEEDBACK_EMAIL is the
  // public support email, used only as a mailto fallback.
  const FEEDBACK_URL = "https://tally.so/r/BEG6lN";
  const FEEDBACK_EMAIL = "pmg7661@gmail.com";

  const PRO_PRICING = {
    monthly: "$9.9/mo",
    yearly: "$99/yr",
    summary: "$9.9/mo or $99/yr",
  };

  // Feature split (revised 2026-12-22): free unlimited captures and
  // basic reports. Screenshot, annotation, blur, console/network logs,
  // reproduction steps and basic Markdown copy never count and are
  // never blocked by the monthly cap. Advanced QA checks and sharing
  // (Check everything, accessibility, visual diff, performance/SEO/
  // broken-link checks, share links, HTML reports, evidence ZIP,
  // tracker issue creation, AI-agent handoff) are included free for
  // up to FREE_ADVANCED_LIMIT advanced reports per calendar month;
  // Pro makes advanced features unlimited. Check everything counts as
  // one advanced report, not one per check. Enforcement is in the
  // background worker, not just popup button hiding.
  const FREE_ADVANCED_LIMIT = 15;
  const FREE_REPORT_LIMIT = FREE_ADVANCED_LIMIT; // legacy alias
  const BASIC_FEATURES = [
    "capture-visible",
    "capture-fullpage",
    "capture-element",
    "copy-page-text",
    "annotation-editor",
    "report-form",
    "evidence-mode",
    "copy-markdown",
  ];
  const FREE_FEATURES = BASIC_FEATURES;
  const ADVANCED_FEATURES = [
    "check-everything",
    "accessibility-check",
    "visual-diff",
    "page-checks",
    "share-link",
    "html-report",
    "export-bundle",
    "tracker-handoff",
    "send-to-agent",
  ];
  const PRO_FEATURES = [
    { id: "unlimited-advanced", label: `Unlimited advanced QA checks & sharing (Free: ${FREE_ADVANCED_LIMIT}/month)` },
    { id: "export-bundle", label: "Evidence bundle .zip — unlimited in Pro" },
    { id: "tracker-handoff", label: "Prefilled GitHub / Linear / Jira issues — unlimited in Pro" },
    { id: "send-to-agent", label: "AI-agent handoff — unlimited in Pro" },
  ];

  // How long a previously verified license keeps working when Polar
  // can't be reached (offline, server error).
  const OFFLINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
  const LICENSE_FETCH_TIMEOUT_MS = 8000;

  // chrome.storage.local keys.
  const LICENSE_STATE_KEY = "bugpacketPolarLicense";
  const FREE_USAGE_KEY = "bugpacketFreeReportUsage";
  // Harness-only Polar API mock. The background worker honors it ONLY
  // when the loaded manifest carries version_name "harness-test" — a
  // marker the test harness adds to its own temporary copy of the
  // extension. The shipped manifest has no version_name, so seeded
  // mock data can never unlock a production build.
  const TEST_MOCK_KEY = "bugpacketPolarTestMock";
  const TEST_MANIFEST_VERSION_NAME = "harness-test";

  function isProFeature(featureId) {
    return PRO_FEATURES.some((f) => f.id === featureId);
  }

  function isAdvancedFeature(featureId) {
    return ADVANCED_FEATURES.includes(featureId);
  }

  function isBasicFeature(featureId) {
    return BASIC_FEATURES.includes(featureId);
  }

  function proFeatureLabel(featureId) {
    const found = PRO_FEATURES.find((f) => f.id === featureId);
    if (found) return found.label;
    if (featureId === "unlimited-reports") return PRO_FEATURES[0].label;
    if (featureId === "evidence-mode") return "Evidence mode";
    if (featureId === "copy-markdown") return "Basic Markdown report";
    if (featureId === "check-everything") return "Check everything";
    if (featureId === "accessibility-check") return "Accessibility check";
    if (featureId === "visual-diff") return "Visual diff";
    if (featureId === "page-checks") return "Page checks";
    if (featureId === "share-link") return "Share link";
    if (featureId === "html-report") return "HTML report";
    if (featureId === "send-to-agent") return "Send to local agent";
    return "This feature";
  }

  function isFeedbackConfigured(url, email) {
    const u = url === undefined ? FEEDBACK_URL : url;
    const e = email === undefined ? FEEDBACK_EMAIL : email;
    return !!(
      (typeof u === "string" && /^https?:\/\//i.test(u.trim())) ||
      (typeof e === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim()))
    );
  }

  // Calendar-month key in the user's local timezone (the cap resets on
  // the 1st, local time — easy to explain in the popup).
  function monthKey(now) {
    const ts =
      typeof now === "number" && Number.isFinite(now) ? now : Date.now();
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  }

  function normalizeFreeUsage(usage, now) {
    const month = monthKey(now);
    if (!usage || typeof usage !== "object" || usage.month !== month) {
      return { month, count: 0 };
    }
    const raw = Number(usage.count);
    const count = Number.isFinite(raw)
      ? Math.min(1000000, Math.max(0, Math.floor(raw)))
      : raw > 0
        ? 1000000
        : 0;
    return { month, count };
  }

  function freeReportAllowance({ paid, usage, now } = {}) {
    const normalized = normalizeFreeUsage(usage, now);
    const at = new Date(typeof now === "number" ? now : Date.now());
    const reset = new Date(at.getFullYear(), at.getMonth() + 1, 1);
    const resetsOn =
      `${reset.getFullYear()}-` +
      `${String(reset.getMonth() + 1).padStart(2, "0")}-01`;
    if (paid) {
      return {
        allowed: true,
        unlimited: true,
        limit: FREE_ADVANCED_LIMIT,
        used: normalized.count,
        remaining: null,
        month: normalized.month,
        resetsOn,
      };
    }
    return {
      allowed: normalized.count < FREE_ADVANCED_LIMIT,
      unlimited: false,
      limit: FREE_ADVANCED_LIMIT,
      used: normalized.count,
      remaining: Math.max(0, FREE_ADVANCED_LIMIT - normalized.count),
      month: normalized.month,
      resetsOn,
    };
  }

  function incrementFreeUsage(usage, now) {
    const normalized = normalizeFreeUsage(usage, now);
    return { month: normalized.month, count: normalized.count + 1 };
  }

  // ---------------------------------------------------------- Polar API
  // Stored license state (chrome.storage.local[LICENSE_STATE_KEY]):
  //   { key, activationId, status: "active"|"invalid",
  //     lastValidatedAt, expiresAt }
  // The key itself must be stored to revalidate; it never leaves the
  // browser except to api.polar.sh in validation requests.

  function normalizeStoredLicense(stored) {
    if (!stored || typeof stored !== "object") return null;
    const key = typeof stored.key === "string" ? stored.key.trim() : "";
    if (!key) return null;
    return {
      key,
      activationId:
        typeof stored.activationId === "string" && stored.activationId.trim()
          ? stored.activationId.trim()
          : null,
      status: stored.status === "invalid" ? "invalid" : "active",
      lastValidatedAt:
        typeof stored.lastValidatedAt === "number" &&
        Number.isFinite(stored.lastValidatedAt) &&
        stored.lastValidatedAt > 0
          ? stored.lastValidatedAt
          : null,
      expiresAt:
        typeof stored.expiresAt === "string" &&
        Number.isFinite(Date.parse(stored.expiresAt))
          ? stored.expiresAt
          : null,
    };
  }

  // Pure gating decision from stored state. `fresh` is the outcome of
  // a just-completed validation: "valid" | "invalid" | "unreachable"
  // | null (no check attempted). Returns the popup/background view:
  // { paid, status, source, hasKey, keyLast4, lastValidatedAt, expiresAt }
  // status: "none" | "active" | "grace" | "invalid" | "expired-grace"
  function evaluateLicense({ stored, fresh, now } = {}) {
    const at = typeof now === "number" ? now : Date.now();
    const state = normalizeStoredLicense(stored);
    if (!state) {
      return {
        paid: false, status: "none", source: "none", hasKey: false,
        keyLast4: null, lastValidatedAt: null, expiresAt: null,
      };
    }
    const base = {
      hasKey: true,
      keyLast4: state.key.length > 4 ? state.key.slice(-4) : "••••",
      lastValidatedAt: state.lastValidatedAt,
      expiresAt: state.expiresAt,
    };
    if (fresh === "valid") {
      return { ...base, paid: true, status: "active", source: "fresh" };
    }
    if (fresh === "invalid" || state.status === "invalid") {
      // Polar said 404: unknown, revoked, disabled, or expired key.
      return { ...base, paid: false, status: "invalid", source: "fresh" };
    }
    // No fresh result, or Polar unreachable: offline grace from the
    // last successful validation.
    if (
      state.lastValidatedAt &&
      state.lastValidatedAt <= at + 5 * 60 * 1000 &&
      at - state.lastValidatedAt <= OFFLINE_GRACE_MS
    ) {
      return {
        ...base,
        paid: true,
        status: fresh === "unreachable" ? "grace" : "active",
        source: fresh === "unreachable" ? "grace" : "cache",
      };
    }
    return { ...base, paid: false, status: "expired-grace", source: "cache" };
  }

  function licenseError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
  }

  function detailText(body) {
    if (!body || typeof body !== "object") return "";
    const d = body.detail;
    if (typeof d === "string") return d;
    if (Array.isArray(d)) {
      return d
        .map((x) =>
          typeof x === "string" ? x : (x && (x.msg || x.message)) || ""
        )
        .join(" ");
    }
    if (d && typeof d === "object") return d.msg || d.message || "";
    return "";
  }

  // fetchImpl: (url, options) => Promise<{ status, json() }> — the
  // global fetch in production, a mock in tests/harness.
  async function polarRequest(fetchImpl, action, payload) {
    let res;
    try {
      const controller =
        typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller
        ? setTimeout(() => controller.abort(), LICENSE_FETCH_TIMEOUT_MS)
        : null;
      try {
        res = await fetchImpl(`${POLAR_API_BASE}/${action}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            organization_id: POLAR_ORGANIZATION_ID,
            ...payload,
          }),
          ...(controller ? { signal: controller.signal } : {}),
        });
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch {
      throw licenseError(
        "network",
        "Couldn't reach Polar to check the license. Check your connection and try again."
      );
    }
    if (!res || typeof res.status !== "number") {
      throw licenseError(
        "server",
        "Polar license check failed (malformed response). Try again in a moment."
      );
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      /* 204 deactivation and some errors have no JSON body */
    }
    return { status: res.status, body };
  }

  // storage adapter: { get(key) -> Promise<value|undefined>,
  //                    set(key, value) -> Promise, remove(key) -> Promise }
  function createLicenseClient({ fetchImpl, storage, now } = {}) {
    const doFetch =
      fetchImpl || ((url, opts) => fetch(url, opts));
    const clock = () => (typeof now === "function" ? now() : Date.now());

    async function readStored() {
      return normalizeStoredLicense(await storage.get(LICENSE_STATE_KEY));
    }

    async function save(state) {
      await storage.set(LICENSE_STATE_KEY, state);
      return state;
    }

    // Validate a stored (or candidate) key. Returns the fresh outcome
    // and persists lastValidatedAt / invalid status. Throws only on
    // unexpected server errors (5xx etc.), which callers treat as
    // "unreachable" for grace purposes.
    async function validateStored(state) {
      const payload = { key: state.key };
      if (state.activationId) payload.activation_id = state.activationId;
      const { status, body } = await polarRequest(doFetch, "validate", payload);
      if (status === 200) {
        const next = {
          ...state,
          status: "active",
          lastValidatedAt: clock(),
          expiresAt:
            body && typeof body.expires_at === "string" ? body.expires_at : null,
        };
        await save(next);
        return { outcome: "valid", state: next };
      }
      if (status === 404) {
        const next = { ...state, status: "invalid" };
        await save(next);
        return { outcome: "invalid", state: next };
      }
      throw licenseError(
        "server",
        `Polar license check failed (HTTP ${status}). Try again in a moment.`
      );
    }

    return {
      // Current gating view. Revalidates with Polar when a key exists
      // and the last check is stale (>60s) or force=true; network or
      // server failure falls back to the 7-day offline grace.
      async getLicenseState({ force = false } = {}) {
        let stored;
        try {
          stored = await readStored();
        } catch {
          // Corrupt/unreadable storage must fail closed, not crash gating.
          return evaluateLicense({ stored: null, now: clock() });
        }
        if (!stored || (stored.status === "invalid" && !force)) {
          return evaluateLicense({ stored, now: clock() });
        }
        const fresh =
          force ||
          !stored.lastValidatedAt ||
          stored.lastValidatedAt > clock() + 5 * 60 * 1000 ||
          clock() - stored.lastValidatedAt > 60 * 1000;
        if (!fresh) return evaluateLicense({ stored, now: clock() });
        try {
          const { outcome, state } = await validateStored(stored);
          return evaluateLicense({ stored: state, fresh: outcome, now: clock() });
        } catch {
          return evaluateLicense({
            stored,
            fresh: "unreachable",
            now: clock(),
          });
        }
      },

      // Activate a pasted key on this install, then validate it.
      // Throws licenseError with code invalid_key | activation_limit |
      // network | server and a user-facing message.
      async activateLicense(rawKey) {
        const key =
          typeof rawKey === "string" ? rawKey.replace(/\s+/g, "") : "";
        if (!key) {
          throw licenseError("invalid_key", "Paste your license key first.");
        }
        const label = `BugPacket Chrome extension`;
        const { status, body } = await polarRequest(doFetch, "activate", {
          key,
          label,
        });
        let activationId = null;
        if (status === 200) {
          // Activation accepted; a missing id (benefit without an
          // activation limit) just means validate decides on its own.
          activationId =
            body && typeof body.id === "string" ? body.id : null;
        } else if (status === 403) {
          const detail = detailText(body);
          if (/limit|maximum|no activations left|already.*activ/i.test(detail)) {
            throw licenseError(
              "activation_limit",
              "This license key has reached its activation limit (3 devices). " +
                "Deactivate BugPacket on another device, or manage activations " +
                "from your Polar customer portal, then try again."
            );
          }
          if (!/not.*(support|enabled)|no activation|without.*activation/i.test(detail)) {
            // Revoked / disabled / expired key.
            throw licenseError(
              "invalid_key",
              "That license key isn't active. It may have been revoked, " +
                "disabled, or the subscription may have ended."
            );
          }
          // Benefit without an activation limit: fall through and
          // validate directly (documented Polar behavior).
        } else if (status === 404) {
          throw licenseError(
            "invalid_key",
            "That license key wasn't recognized. Check for typos — the key " +
              "is in your Polar purchase email."
          );
        } else {
          throw licenseError(
            "server",
            `Polar activation failed (HTTP ${status}). Try again in a moment.`
          );
        }
        const candidate = {
          key,
          activationId,
          status: "active",
          lastValidatedAt: null,
          expiresAt: null,
        };
        const previous = await readStored().catch(() => null);
        const previousIsOther = previous && previous.key !== key;
        let result;
        try {
          result = await validateStored(candidate);
        } catch (err) {
          // Activation consumed a slot but validation was unreachable:
          // keep the activation id locally (unless it would clobber a
          // different working license) so a later check can recover
          // instead of burning another activation.
          if (previousIsOther) await save(previous).catch(() => {});
          else await save(candidate).catch(() => {});
          if (err && err.code === "network") throw err;
          throw licenseError(
            "server",
            "Polar activation succeeded but validation failed. Try again in a moment."
          );
        }
        if (result.outcome !== "valid") {
          if (previousIsOther) await save(previous);
          else await storage.remove(LICENSE_STATE_KEY);
          throw licenseError(
            "invalid_key",
            "That license key isn't active. It may have been revoked, " +
              "disabled, or the subscription may have ended."
          );
        }
        return evaluateLicense({
          stored: result.state,
          fresh: "valid",
          now: clock(),
        });
      },

      // Deactivate this install (frees the activation slot) and clear
      // local state. Local state is cleared even if Polar is
      // unreachable or the activation is already gone, so the user is
      // never trapped; the return value says whether Polar confirmed.
      async deactivateLicense() {
        const stored = await readStored();
        let confirmed = false;
        if (stored && stored.activationId) {
          try {
            const { status } = await polarRequest(doFetch, "deactivate", {
              key: stored.key,
              activation_id: stored.activationId,
            });
            confirmed = status === 204 || status === 200 || status === 404;
          } catch {
            confirmed = false;
          }
        } else {
          confirmed = true;
        }
        await storage.remove(LICENSE_STATE_KEY);
        return {
          confirmed,
          state: evaluateLicense({ stored: null, now: clock() }),
        };
      },
    };
  }

  // Harness mock fetch: answers from seeded responses shaped
  // { enabled: true, keys: { "<key>": { activate: {status, body},
  //   validate: {status, body}, deactivate: {status, body} } } }
  // Unknown keys get Polar's documented 404. Only ever wired up by
  // the background worker in harness-test manifest builds (see above).
  function createMockFetch(mock) {
    return async (url, opts) => {
      const action = String(url).split("/").pop();
      let payload = {};
      try {
        payload = JSON.parse(opts.body || "{}");
      } catch {
        /* ignore */
      }
      const entry =
        mock && mock.keys && payload.key ? mock.keys[payload.key] : null;
      const canned = entry && entry[action];
      const status = canned ? canned.status : 404;
      const body = canned ? canned.body || null : { detail: "Not found" };
      return { status, json: async () => body };
    };
  }

  return {
    POLAR_ORGANIZATION_ID,
    POLAR_CHECKOUT_URL,
    POLAR_API_BASE,
    FEEDBACK_URL,
    FEEDBACK_EMAIL,
    PRO_PRICING,
    FREE_REPORT_LIMIT,
    FREE_ADVANCED_LIMIT,
    BASIC_FEATURES,
    FREE_FEATURES,
    ADVANCED_FEATURES,
    PRO_FEATURES,
    OFFLINE_GRACE_MS,
    LICENSE_STATE_KEY,
    FREE_USAGE_KEY,
    TEST_MOCK_KEY,
    TEST_MANIFEST_VERSION_NAME,
    isFeedbackConfigured,
    isProFeature,
    isAdvancedFeature,
    isBasicFeature,
    proFeatureLabel,
    monthKey,
    normalizeFreeUsage,
    freeReportAllowance,
    incrementFreeUsage,
    normalizeStoredLicense,
    evaluateLicense,
    createLicenseClient,
    createMockFetch,
  };
});
