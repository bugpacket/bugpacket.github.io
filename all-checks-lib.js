// BugPacket — one-click "check everything" summary helpers (pure, tested).
// Entries: { id, label, status: ok|warn|fail|error|skipped, summary, markdown? }
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.BugPacketAllChecks = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const SUGGESTIONS = {
    accessibility: [
      "Fix critical/serious violations first — they block real users.",
      "Add labels to form controls and alt text to informative images.",
      "Check color contrast of text against its background (WCAG AA).",
    ],
    performance: [
      "Shrink or defer the largest resources to improve LCP.",
      "Reserve space for images/ads to reduce layout shift (CLS).",
      "Split long JavaScript tasks so the page stays responsive.",
    ],
    seo: [
      "Give the page a unique title (30–60 chars) and meta description.",
      "Use exactly one h1 and keep heading levels in order.",
      "Add Open Graph tags so shared links show a proper preview.",
    ],
    links: [
      "Update or remove broken links; check redirects land on live pages.",
      "Fix in-page anchors that point to missing sections.",
    ],
    visual: [
      "Review the highlighted regions — confirm each change was intended.",
      "Re-save the baseline once the new design is approved.",
    ],
  };

  function statusFor(id, res) {
    if (!res) return "error";
    if (id === "accessibility") {
      const v = res.counts?.violationNodes || 0;
      return v === 0 ? "ok" : v <= 5 ? "warn" : "fail";
    }
    if (id === "performance") {
      const n = res.issues?.length || 0;
      return n === 0 ? "ok" : n <= 2 ? "warn" : "fail";
    }
    if (id === "seo") {
      if ((res.counts?.fail || 0) > 0) return "fail";
      return (res.counts?.warn || 0) > 0 ? "warn" : "ok";
    }
    if (id === "links") {
      if ((res.counts?.broken || 0) > 0) return "fail";
      return (res.counts?.unknown || 0) > 0 ? "warn" : "ok";
    }
    if (id === "visual") return (res.changedPixels || 0) > 0 ? "warn" : "ok";
    return "ok";
  }

  function suggestionsFor(entry) {
    if (!entry || entry.status === "ok" || entry.status === "skipped") return [];
    if (entry.status === "error")
      return ["Reload the tab and run the check again; some sites block extension scripts."];
    if (entry.status !== "warn" && entry.status !== "fail") return [];
    return (SUGGESTIONS[entry.id] || []).slice();
  }

  function summarize(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const counts = { ok: 0, warn: 0, fail: 0, error: 0, skipped: 0 };
    for (const e of list) {
      if (Object.prototype.hasOwnProperty.call(counts, e?.status)) counts[e.status]++;
    }
    const ran = counts.ok + counts.warn + counts.fail + counts.error;
    const headline =
      counts.fail > 0
        ? `${counts.fail} check(s) need attention`
        : counts.warn > 0
          ? `Looks mostly good — ${counts.warn} warning(s)`
          : counts.error > 0
            ? "Some checks could not run"
            : ran === 0
              ? "No checks ran"
              : "All checks passed 🎉";
    return { counts, ran, headline };
  }

  function buildCombinedMarkdown(entries, opts = {}) {
    const list = Array.isArray(entries) ? entries : [];
    const { url = "", title = "" } = opts || {};
    const capturedAt = Number.isFinite(opts?.capturedAt) ? opts.capturedAt : Date.now();
    const { headline, counts } = summarize(list);
    const cell = (v) => String(v || "").replace(/\s+/g, " ").trim().replace(/\|/g, "\\|");
    const oneLine = (v) => String(v || "").replace(/\s+/g, " ").trim();
    const lines = [
      `# BugPacket — full page check`,
      "",
      `- **Page:** ${oneLine(title) ? `${oneLine(title)} — ` : ""}${oneLine(url)}`,
      `- **Checked:** ${new Date(capturedAt).toISOString()}`,
      `- **Result:** ${headline} (${counts.ok} ok, ${counts.warn} warning, ${counts.fail} fail, ${counts.error} error, ${counts.skipped} skipped)`,
      "",
      `| Check | Status | Summary |`,
      `| --- | --- | --- |`,
      ...list.map(
        (e) => `| ${cell(e?.label)} | ${String(e?.status || "").toUpperCase()} | ${cell(e?.summary)} |`
      ),
      "",
    ];
    const fixes = list.flatMap((e) =>
      suggestionsFor(e).map((s) => `- **${oneLine(e?.label)}:** ${s}`)
    );
    if (fixes.length) lines.push("## Suggested fixes", "", ...fixes, "");
    for (const e of list) {
      if (!e) continue;
      if (e.markdown) lines.push(String(e.markdown).trim(), "");
      else if (e.status === "skipped") lines.push(`## ${oneLine(e.label)}`, "", `Skipped — ${oneLine(e.summary)}`, "");
      else if (e.status === "error") lines.push(`## ${oneLine(e.label)}`, "", `Could not run — ${oneLine(e.summary)}`, "");
    }
    return lines.join("\n");
  }

  return { SUGGESTIONS, statusFor, suggestionsFor, summarize, buildCombinedMarkdown };
});
