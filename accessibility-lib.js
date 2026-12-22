// BugPacket — accessibility check (axe-core) result shaping + Markdown.
// Pure functions, shared by the background worker and Node tests.
// axe-core itself is bundled unmodified in vendor/axe.min.js (MPL-2.0,
// see vendor/AXE-CORE-LICENSE.txt) and injected into the active tab only
// when the user clicks "Accessibility check" (activeTab + scripting;
// no new permissions, no uploads — results stay local).

(function (root, factory) {
  const api = factory();
  root.BugPacketA11y = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const IMPACT_ORDER = ["critical", "serious", "moderate", "minor"];
  const MAX_RULES = 50;
  const MAX_NODES_PER_RULE = 10;
  const MAX_HTML_CHARS = 300;

  // HTML snippets come from the user's own page; still strip the values
  // most likely to be secrets/PII before they land in a shared report.
  function redactHtml(html) {
    let out = String(html || "").replace(/\s+/g, " ").trim();
    out = out.replace(
      /\b(value|placeholder|title|aria-label|alt)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi,
      (m, attr) =>
        /^(value)$/i.test(attr) ? `${attr}="<redacted>"` : m
    );
    out = out.replace(
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
      "<email>"
    );
    out = out.replace(
      /(?:\+\d|\b\d)[\d\s().-]{7,}\d/g,
      (m) => (m.replace(/\D/g, "").length >= 9 ? "<phone>" : m)
    );
    if (out.length > MAX_HTML_CHARS) out = out.slice(0, MAX_HTML_CHARS) + "…";
    return out;
  }

  function normalizeNode(node) {
    const flatTarget = (t) =>
      Array.isArray(t) ? t.map(flatTarget).join(" > ") : String(t);
    const target = Array.isArray(node?.target)
      ? node.target.map(flatTarget).join(" > ")
      : String(node?.target || "");
    const checks = []
      .concat(node?.any || [], node?.all || [], node?.none || [])
      .map((c) => String(c?.message || "").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    return {
      target,
      html: redactHtml(node?.html),
      failureSummary: String(node?.failureSummary || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 500),
      messages: [...new Set(checks)].slice(0, 3),
    };
  }

  function normalizeRule(rule) {
    const nodes = Array.isArray(rule?.nodes) ? rule.nodes : [];
    return {
      id: String(rule?.id || "unknown"),
      impact: IMPACT_ORDER.includes(rule?.impact) ? rule.impact : "minor",
      help: String(rule?.help || rule?.description || rule?.id || ""),
      description: String(rule?.description || ""),
      helpUrl: String(rule?.helpUrl || ""),
      tags: (Array.isArray(rule?.tags) ? rule.tags : [])
        .map(String)
        .filter((t) => /^wcag/.test(t)),
      nodeCount: nodes.length,
      nodes: nodes.slice(0, MAX_NODES_PER_RULE).map(normalizeNode),
      truncatedNodes: Math.max(0, nodes.length - MAX_NODES_PER_RULE),
    };
  }

  // raw: axe.run() result (violations/incomplete/passes counts).
  // meta: { url, title, viewport, capturedAt }
  function normalizeAxeResults(raw, meta = {}) {
    meta = meta || {};
    const allViolations = (Array.isArray(raw?.violations) ? raw.violations : [])
      .map(normalizeRule)
      .sort(
        (a, b) =>
          IMPACT_ORDER.indexOf(a.impact) - IMPACT_ORDER.indexOf(b.impact) ||
          b.nodeCount - a.nodeCount
      );
    const violations = allViolations.slice(0, MAX_RULES);
    const allIncomplete = (Array.isArray(raw?.incomplete) ? raw.incomplete : []).map(normalizeRule);
    const incomplete = allIncomplete.slice(0, MAX_RULES);
    const byImpact = { critical: 0, serious: 0, moderate: 0, minor: 0 };
    let violationNodes = 0;
    for (const v of allViolations) {
      byImpact[v.impact] += v.nodeCount;
      violationNodes += v.nodeCount;
    }
    const oneLine = (v) => String(v || "").replace(/\s+/g, " ").trim();
    return {
      kind: "bugpacket-accessibility",
      version: 1,
      engine: `axe-core ${raw?.testEngine?.version || "4.10.3"}`,
      url: oneLine(meta.url || raw?.url || ""),
      title: oneLine(meta.title || ""),
      viewport: meta.viewport || null,
      capturedAt: meta.capturedAt ?? Date.now(),
      counts: {
        violationRules: allViolations.length,
        violationNodes,
        byImpact,
        incompleteRules: allIncomplete.length,
        incompleteNodes: allIncomplete.reduce((s, r) => s + r.nodeCount, 0),
        passes: Array.isArray(raw?.passes) ? raw.passes.length : 0,
      },
      violations,
      incomplete,
    };
  }

  function summaryLine(result) {
    const c = result.counts;
    if (!c.violationNodes) return "No automated accessibility violations found.";
    const parts = IMPACT_ORDER.filter((i) => c.byImpact[i] > 0).map(
      (i) => `${c.byImpact[i]} ${i}`
    );
    return (
      `${c.violationNodes} violation${c.violationNodes === 1 ? "" : "s"} ` +
      `across ${c.violationRules} rule${c.violationRules === 1 ? "" : "s"} ` +
      `(${parts.join(", ")})`
    );
  }

  function ruleLines(rule) {
    const lines = [
      `#### [${rule.impact}] ${rule.help} (\`${String(rule.id).replace(/`/g, "'")}\`, ${rule.nodeCount} element${rule.nodeCount === 1 ? "" : "s"})`,
      "",
    ];
    if (rule.description && rule.description !== rule.help) {
      lines.push(rule.description, "");
    }
    for (const node of rule.nodes) {
      lines.push(`- \`${String(node.target).replace(/`/g, "'")}\``);
      if (node.html) lines.push(`  - HTML: \`${node.html.replace(/`/g, "'")}\``);
      const why = node.failureSummary || node.messages[0] || "";
      if (why) lines.push(`  - Fix: ${why}`);
    }
    if (rule.truncatedNodes > 0) {
      lines.push(`- … and ${rule.truncatedNodes} more elements (see accessibility.json in the bundle)`);
    }
    if (rule.helpUrl) lines.push(`- Rule help: ${rule.helpUrl}`);
    lines.push("");
    return lines;
  }

  // Standalone report (copied on its own) — also embedded into the
  // evidence Markdown via meta.accessibility.markdown.
  function buildAccessibilityMarkdown(result, { heading = true } = {}) {
    const lines = [];
    if (heading) lines.push("## Accessibility check (automated)", "");
    lines.push(`- **Page:** ${result.title || "(untitled)"}`);
    lines.push(`- **URL:** ${result.url}`);
    lines.push(
      `- **Checked:** ${new Date(result.capturedAt).toISOString()} with ${result.engine} (WCAG 2.0/2.1 A+AA + best practice), locally in BugPacket`
    );
    if (result.viewport) {
      lines.push(`- **Viewport:** ${result.viewport.width}×${result.viewport.height}`);
    }
    lines.push(`- **Result:** ${summaryLine(result)}`);
    if (result.counts.incompleteNodes) {
      lines.push(
        `- **Needs manual review:** ${result.counts.incompleteNodes} element(s) across ${result.counts.incompleteRules} rule(s) axe could not decide automatically`
      );
    }
    lines.push("");
    if (result.violations.length) {
      lines.push("### Violations", "");
      for (const rule of result.violations) lines.push(...ruleLines(rule));
      if (result.counts.violationRules > result.violations.length) {
        lines.push(
          `- … and ${result.counts.violationRules - result.violations.length} more rules (see accessibility.json in the bundle)`,
          ""
        );
      }
    } else {
      lines.push(
        "No violations were detected by the automated rules that ran. " +
          "That is not a compliance guarantee — automated checks only " +
          "catch part of WCAG (keyboard flow, focus order, and screen-" +
          "reader announcements still need manual testing).",
        ""
      );
    }
    if (result.incomplete.length) {
      lines.push("### Needs manual review", "");
      for (const rule of result.incomplete) lines.push(...ruleLines(rule));
    }
    lines.push(
      "> Automated accessibility checks find only a subset of issues and " +
        "do not certify WCAG/legal compliance. Verify fixes with keyboard " +
        "and screen-reader testing."
    );
    return lines.join("\n") + "\n";
  }

  return {
    IMPACT_ORDER,
    redactHtml,
    normalizeAxeResults,
    summaryLine,
    buildAccessibilityMarkdown,
  };
});
