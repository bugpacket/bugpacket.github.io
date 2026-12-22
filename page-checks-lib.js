// BugPacket — page checks: performance metrics, SEO meta, broken links.
// Pure functions shared by the background worker and Node tests. Raw data
// is collected in the active tab on the user's click (activeTab +
// scripting; no new permissions). Performance/SEO read only the loaded
// page. The link check issues HEAD/GET requests from the page context to
// the page's own links (max 50, disclosed in the UI/report); CORS-blocked
// cross-origin targets are reported as "unknown", never as broken.

(function (root, factory) {
  const api = factory();
  root.BugPacketPageChecks = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const num = (v) =>
    typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : null;
  const str = (v, max = 300) => String(v || "").replace(/\s+/g, " ").trim().slice(0, max);

  function grade(value, good, poor) {
    if (value == null || Number.isNaN(value)) return "unknown";
    if (value <= good) return "good";
    if (value <= poor) return "needs-improvement";
    return "poor";
  }

  // ---------------------------------------------------------- performance
  // raw: { navigation:{ttfb,domContentLoaded,loadEvent,transferSize,
  //   encodedBodySize,decodedBodySize}, paint:{firstPaint,
  //   firstContentfulPaint}, lcp, cls, longTasks:{count,totalMs,maxMs},
  //   resources:{count,transferSize,byType}, domNodes, jsHeapUsed }
  function normalizePerformance(raw, meta = {}) {
    meta = meta || {};
    const nav = raw?.navigation || {};
    const paint = raw?.paint || {};
    const metrics = {
      ttfbMs: num(nav.ttfb),
      firstContentfulPaintMs: num(paint.firstContentfulPaint),
      largestContentfulPaintMs: num(raw?.lcp),
      cumulativeLayoutShift:
        typeof raw?.cls === "number" && Number.isFinite(raw.cls)
          ? Math.max(0, Math.round(raw.cls * 1000) / 1000)
          : null,
      domContentLoadedMs: num(nav.domContentLoaded),
      loadEventMs: num(nav.loadEvent),
      transferSizeBytes: num(nav.transferSize),
      domNodes: num(raw?.domNodes),
      jsHeapUsedBytes: num(raw?.jsHeapUsed),
    };
    const grades = {
      ttfb: grade(metrics.ttfbMs, 800, 1800),
      fcp: grade(metrics.firstContentfulPaintMs, 1800, 3000),
      lcp: grade(metrics.largestContentfulPaintMs, 2500, 4000),
      cls: grade(metrics.cumulativeLayoutShift, 0.1, 0.25),
    };
    const resources = {
      count: num(raw?.resources?.count) || 0,
      transferSizeBytes: num(raw?.resources?.transferSize) || 0,
      byType: Object.fromEntries(
        Object.entries(raw?.resources?.byType || {})
          .slice(0, 12)
          .map(([k, v]) => [str(k, 40), { count: num(v?.count) || 0, transferSizeBytes: num(v?.transferSize) || 0 }])
      ),
      largest: (Array.isArray(raw?.resources?.largest) ? raw.resources.largest : [])
        .slice(0, 10)
        .map((r) => ({ name: str(r?.name, 200), type: str(r?.type, 40), transferSizeBytes: num(r?.transferSize) || 0, durationMs: num(r?.duration) })),
    };
    const longTasks = {
      count: num(raw?.longTasks?.count) || 0,
      totalMs: num(raw?.longTasks?.totalMs) || 0,
      maxMs: num(raw?.longTasks?.maxMs) || 0,
    };
    const issues = [];
    if (grades.lcp === "poor") issues.push(`LCP ${metrics.largestContentfulPaintMs}ms is poor (>4000ms)`);
    else if (grades.lcp === "needs-improvement") issues.push(`LCP ${metrics.largestContentfulPaintMs}ms needs improvement (>2500ms)`);
    if (grades.cls === "poor") issues.push(`CLS ${metrics.cumulativeLayoutShift} is poor (>0.25)`);
    else if (grades.cls === "needs-improvement") issues.push(`CLS ${metrics.cumulativeLayoutShift} needs improvement (>0.1)`);
    if (grades.ttfb === "poor") issues.push(`TTFB ${metrics.ttfbMs}ms is poor (>1800ms)`);
    if (longTasks.count >= 5) issues.push(`${longTasks.count} long tasks (>${50}ms) totalling ${longTasks.totalMs}ms may block interaction`);
    if (resources.transferSizeBytes > 3_000_000) issues.push(`Page transferred ${(resources.transferSizeBytes / 1e6).toFixed(1)}MB of resources`);
    if (metrics.domNodes > 3000) issues.push(`Large DOM: ${metrics.domNodes} nodes`);
    return {
      kind: "bugpacket-performance", version: 1,
      url: str(meta.url || raw?.url, 500), title: str(meta.title, 200),
      capturedAt: meta.capturedAt ?? Date.now(),
      metrics, grades, resources, longTasks, issues,
    };
  }

  // ------------------------------------------------------------------ SEO
  function normalizeSeo(raw, meta = {}) {
    meta = meta || {};
    const d = raw || {};
    const checks = [];
    const add = (id, status, detail) => checks.push({ id, status, detail });
    const title = str(d.title, 300);
    if (!title) add("title", "fail", "Missing <title>");
    else if (title.length < 10 || title.length > 60) add("title", "warn", `Title is ${title.length} chars (aim 10–60): "${title}"`);
    else add("title", "pass", `Title ${title.length} chars: "${title}"`);

    const desc = str(d.metaDescription, 400);
    if (!desc) add("meta-description", "fail", "Missing meta description");
    else if (desc.length < 50 || desc.length > 160) add("meta-description", "warn", `Meta description is ${desc.length} chars (aim 50–160)`);
    else add("meta-description", "pass", `Meta description ${desc.length} chars`);

    if (!d.canonical) add("canonical", "warn", "No canonical link");
    else add("canonical", "pass", `Canonical: ${str(d.canonical, 200)}`);

    if (/noindex/i.test(d.robots || "")) add("robots", "warn", `Robots meta contains noindex: "${str(d.robots, 100)}"`);
    else add("robots", "pass", d.robots ? `Robots: ${str(d.robots, 100)}` : "No robots restriction");

    if (!d.viewport) add("viewport", "fail", "Missing viewport meta (mobile rendering)");
    else add("viewport", "pass", "Viewport meta present");
    if (!d.lang) add("lang", "warn", "Missing <html lang>");
    else add("lang", "pass", `lang="${str(d.lang, 20)}"`);

    const h1 = num(d.h1Count) || 0;
    if (h1 === 0) add("h1", "fail", "No <h1>");
    else if (h1 > 1) add("h1", "warn", `${h1} <h1> elements (aim for 1)`);
    else add("h1", "pass", `One <h1>: "${str(d.h1Text, 120)}"`);
    const skips = num(d.headingSkips) || 0;
    if (skips > 0) add("heading-order", "warn", `${skips} heading level skip(s) (e.g. h2 → h4)`);
    else add("heading-order", "pass", "Heading levels do not skip");

    const imgs = num(d.imageCount) || 0, noAlt = num(d.imagesMissingAlt) || 0;
    if (imgs && noAlt) add("image-alt", "warn", `${noAlt}/${imgs} images missing alt text`);
    else add("image-alt", "pass", imgs ? `All ${imgs} images have alt attributes` : "No images");

    const og = ["ogTitle", "ogDescription", "ogImage"].filter((k) => d[k]);
    if (og.length === 3) add("open-graph", "pass", "Open Graph title/description/image present");
    else add("open-graph", og.length ? "warn" : "fail", `Open Graph incomplete (${og.length}/3: title, description, image)`);
    if (!d.twitterCard) add("twitter-card", "warn", "No twitter:card meta");
    else add("twitter-card", "pass", `twitter:card="${str(d.twitterCard, 40)}"`);
    if (!d.structuredDataCount) add("structured-data", "warn", "No JSON-LD structured data");
    else add("structured-data", "pass", `${d.structuredDataCount} JSON-LD block(s)`);
    if (!d.favicon) add("favicon", "warn", "No favicon link");
    else add("favicon", "pass", "Favicon present");
    if (!d.charset) add("charset", "warn", "No charset declared");
    else add("charset", "pass", `Charset ${str(d.charset, 30)}`);

    const counts = { pass: 0, warn: 0, fail: 0 };
    for (const c of checks) counts[c.status]++;
    return {
      kind: "bugpacket-seo", version: 1,
      url: str(meta.url || d.url, 500), title, capturedAt: meta.capturedAt ?? Date.now(),
      counts, checks,
      fields: {
        metaDescription: desc, canonical: str(d.canonical, 300), robots: str(d.robots, 100),
        lang: str(d.lang, 20), h1Count: h1, imageCount: imgs, imagesMissingAlt: noAlt,
      },
    };
  }

  // ---------------------------------------------------------------- links
  // raw entries: { href, text, status|null, finalUrl, error, anchorMissing }
  function classifyLink(entry) {
    const href = String(entry?.href || "");
    if (!href || href === "#") return "placeholder";
    if (/^(mailto|tel|sms|javascript|data|blob):/i.test(href)) return "skipped";
    if (entry.anchorMissing) return "broken";
    const s = entry.status;
    if (typeof s === "number") {
      if (s >= 200 && s < 300) return entry.redirected ? "redirect" : "ok";
      if (s >= 300 && s < 400) return "redirect";
      if (s >= 400) return "broken";
    }
    return "unknown"; // CORS / network / timeout — not proof of breakage
  }

  function normalizeLinks(raw, meta = {}) {
    meta = meta || {};
    const entries = (Array.isArray(raw?.links) ? raw.links : []).slice(0, 200).map((e) => ({
      href: str(e?.href, 500), text: str(e?.text, 120),
      status: typeof e?.status === "number" ? e.status : null,
      finalUrl: str(e?.finalUrl, 500), error: str(e?.error, 120),
      result: classifyLink(e || {}),
    }));
    const counts = { total: num(raw?.totalOnPage) ?? entries.length, checked: entries.length, ok: 0, redirect: 0, broken: 0, unknown: 0, placeholder: 0, skipped: 0 };
    for (const e of entries) counts[e.result]++;
    return {
      kind: "bugpacket-links", version: 1,
      url: str(meta.url || raw?.url, 500), title: str(meta.title, 200),
      capturedAt: meta.capturedAt ?? Date.now(),
      truncated: !!raw?.truncated, counts, links: entries,
    };
  }

  // ------------------------------------------------------------- markdown
  const kb = (b) => (b == null ? "n/a" : b >= 1e6 ? `${(b / 1e6).toFixed(2)} MB` : `${Math.round(b / 1024)} KB`);
  const ms = (v) => (v == null ? "n/a" : `${v} ms`);

  function performanceMarkdown(r) {
    const m = r.metrics, g = r.grades;
    const lines = [
      "## Performance check (this load, local)", "",
      `- **Page:** ${r.title || "(untitled)"}`, `- **URL:** ${r.url}`,
      `- **Checked:** ${new Date(r.capturedAt).toISOString()} in BugPacket (real browser load, not a lab run)`, "",
      "| Metric | Value | Grade |", "|---|---|---|",
      `| TTFB | ${ms(m.ttfbMs)} | ${g.ttfb} |`,
      `| First Contentful Paint | ${ms(m.firstContentfulPaintMs)} | ${g.fcp} |`,
      `| Largest Contentful Paint | ${ms(m.largestContentfulPaintMs)} | ${g.lcp} |`,
      `| Cumulative Layout Shift | ${m.cumulativeLayoutShift ?? "n/a"} | ${g.cls} |`,
      `| DOMContentLoaded | ${ms(m.domContentLoadedMs)} | |`,
      `| Load event | ${ms(m.loadEventMs)} | |`,
      `| Resources | ${r.resources.count} (${kb(r.resources.transferSizeBytes)} transferred) | |`,
      `| Long tasks (>50ms) | ${r.longTasks.count} (total ${r.longTasks.totalMs} ms, max ${r.longTasks.maxMs} ms) | |`,
      `| DOM nodes | ${m.domNodes ?? "n/a"} | |`, "",
    ];
    if (r.issues.length) lines.push("### Issues", "", ...r.issues.map((i) => `- ${i}`), "");
    else lines.push("No performance issues over the built-in thresholds on this load.", "");
    if (r.resources.largest.length) {
      lines.push("### Largest resources", "");
      for (const x of r.resources.largest) lines.push(`- ${kb(x.transferSizeBytes)} ${x.type || ""} ${x.name}`);
      lines.push("");
    }
    lines.push("> One real load on this device/network. Values vary by cache, device and connection; compare like-for-like before/after a change.");
    return lines.join("\n") + "\n";
  }

  function seoMarkdown(r) {
    const icon = { pass: "✅", warn: "⚠️", fail: "❌" };
    const lines = [
      "## SEO meta check (local)", "",
      `- **Page:** ${r.title || "(untitled)"}`, `- **URL:** ${r.url}`,
      `- **Checked:** ${new Date(r.capturedAt).toISOString()} in BugPacket`,
      `- **Result:** ${r.counts.pass} pass, ${r.counts.warn} warning(s), ${r.counts.fail} failure(s)`, "",
    ];
    for (const c of r.checks) lines.push(`- ${icon[c.status]} **${c.id}** — ${c.detail}`);
    lines.push("", "> On-page meta/DOM signals only; this does not check indexing, backlinks, or ranking.");
    return lines.join("\n") + "\n";
  }

  function linksMarkdown(r) {
    const c = r.counts;
    const lines = [
      "## Broken-link check (local)", "",
      `- **Page:** ${r.title || "(untitled)"}`, `- **URL:** ${r.url}`,
      `- **Checked:** ${new Date(r.capturedAt).toISOString()} in BugPacket`,
      `- **Result:** ${c.checked} checked of ${c.total} link(s) on page — ${c.ok} ok, ${c.redirect} redirect, ${c.broken} broken, ${c.unknown} unknown, ${c.placeholder} placeholder, ${c.skipped} skipped`,
      "",
    ];
    const broken = r.links.filter((l) => l.result === "broken");
    if (broken.length) {
      lines.push("### Broken", "");
      for (const l of broken) lines.push(`- ${l.status ? `HTTP ${l.status}` : "missing anchor target"} — ${l.href}${l.text ? ` ("${l.text}")` : ""}`);
      lines.push("");
    } else lines.push("No broken links found among the checked links.", "");
    const unknown = r.links.filter((l) => l.result === "unknown");
    if (unknown.length) {
      lines.push("### Could not verify (CORS/network — not proof of breakage)", "");
      for (const l of unknown.slice(0, 20)) lines.push(`- ${l.href}${l.error ? ` (${l.error})` : ""}`);
      if (unknown.length > 20) lines.push(`- … and ${unknown.length - 20} more`);
      lines.push("");
    }
    if (r.truncated) lines.push("> Only the first 50 unique links were requested; the rest were not checked.", "");
    lines.push("> Requests were sent from this page in your browser (HEAD, falling back to GET). Login-walled or bot-protected targets may report differently for other visitors.");
    return lines.join("\n") + "\n";
  }

  const BUILDERS = { performance: performanceMarkdown, seo: seoMarkdown, links: linksMarkdown };
  const NORMALIZERS = { performance: normalizePerformance, seo: normalizeSeo, links: normalizeLinks };

  function summaryLine(kind, r) {
    if (kind === "performance") {
      return r.issues.length
        ? `Performance: ${r.issues.length} issue(s) — LCP ${ms(r.metrics.largestContentfulPaintMs)}, CLS ${r.metrics.cumulativeLayoutShift ?? "n/a"}.`
        : `Performance looks OK on this load — LCP ${ms(r.metrics.largestContentfulPaintMs)}, CLS ${r.metrics.cumulativeLayoutShift ?? "n/a"}.`;
    }
    if (kind === "seo") return `SEO meta: ${r.counts.pass} pass, ${r.counts.warn} warning(s), ${r.counts.fail} failure(s).`;
    return `Links: ${r.counts.broken} broken, ${r.counts.unknown} unknown, ${r.counts.ok} ok of ${r.counts.checked} checked.`;
  }

  // Combined container kept per-tab; sections replaced individually.
  function mergePageChecks(existing, kind, result) {
    if (!BUILDERS[kind]) throw new TypeError(`unknown page-check kind: ${kind}`);
    const base = existing && existing.url === result.url
      ? existing
      : { kind: "bugpacket-page-checks", version: 1, url: result.url, title: result.title, sections: {} };
    base.title = result.title || base.title;
    base.sections = { ...(base.sections || {}), [kind]: { ...result, markdown: BUILDERS[kind](result) } };
    base.capturedAt = result.capturedAt;
    base.markdown = ["performance", "seo", "links"]
      .filter((k) => base.sections[k])
      .map((k) => base.sections[k].markdown.trimEnd())
      .join("\n\n") + "\n";
    return base;
  }

  return { grade, classifyLink, normalizePerformance, normalizeSeo, normalizeLinks, performanceMarkdown, seoMarkdown, linksMarkdown, summaryLine, mergePageChecks, BUILDERS, NORMALIZERS };
});
