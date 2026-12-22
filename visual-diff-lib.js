// BugPacket — local visual diff (before/after screenshot comparison).
// Pure functions, shared by the background worker and Node tests.
// The user saves a baseline screenshot of the visible tab, changes
// something (deploy, reload, resize, staging vs prod tab), then compares:
// pixels are compared locally in the worker — no uploads, no new
// permissions (captureVisibleTab under the existing activeTab grant).
// The result (changed ratio + changed regions) attaches to the evidence
// packet like the accessibility check does.

(function (root, factory) {
  const api = factory();
  root.BugPacketVisualDiff = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  // Weighted per-pixel color distance above this counts as "changed".
  // ~16/255 ignores anti-aliasing shimmer and sub-pixel text rendering
  // differences while still catching real color/layout changes.
  const DEFAULT_THRESHOLD = 16;
  // Changed regions are found on a coarse grid, then adjacent changed
  // cells merge into bounding boxes a human can act on.
  const DEFAULT_CELL = 32;
  const MAX_REGIONS = 12;

  // before/after: { data: Uint8ClampedArray (RGBA), width, height }
  // Returns changed mask over the union area plus region boxes in the
  // coordinate space of the (possibly downscaled) analysis images.
  // opts.scale maps analysis px back to original screenshot px.
  function compareImages(before, after, opts = {}) {
    opts = opts || {};
    const threshold = Number.isFinite(opts.threshold)
      ? Math.max(0, opts.threshold)
      : DEFAULT_THRESHOLD;
    const cell = Number.isFinite(opts.cellSize)
      ? Math.max(4, Math.floor(opts.cellSize))
      : DEFAULT_CELL;
    const scale = Number.isFinite(opts.scale) && opts.scale > 0 ? opts.scale : 1;
    const dim = (v) => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
    const bw = dim(before?.width), bh = dim(before?.height);
    const aw = dim(after?.width), ah = dim(after?.height);
    const width = Math.max(bw, aw);
    const height = Math.max(bh, ah);
    const overlapW = Math.min(bw, aw);
    const overlapH = Math.min(bh, ah);
    const mask = new Uint8Array(width * height);
    let changedPixels = 0;

    for (let y = 0; y < overlapH; y++) {
      const bRow = y * bw * 4;
      const aRow = y * aw * 4;
      const mRow = y * width;
      for (let x = 0; x < overlapW; x++) {
        if (pixelChangedAt(before?.data || [], after?.data || [], bRow + x * 4, aRow + x * 4, threshold)) {
          mask[mRow + x] = 1;
          changedPixels++;
        }
      }
    }
    // Area present in only one image (viewport/size changed) is changed.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (x < overlapW && y < overlapH) continue;
        mask[y * width + x] = 1;
        changedPixels++;
      }
    }

    const totalPixels = width * height;
    const regions = findRegions(mask, width, height, cell, scale);
    return {
      width,
      height,
      sizeChanged: bw !== aw || bh !== ah,
      beforeSize: { width: bw, height: bh },
      afterSize: { width: aw, height: ah },
      totalPixels,
      changedPixels,
      changedRatio: totalPixels ? changedPixels / totalPixels : 0,
      threshold,
      regions,
      mask,
    };
  }

  // Rows differ when widths differ, hence separate offsets.
  function pixelChangedAt(before, after, bi, ai, threshold) {
    const ba = before[bi + 3] / 255;
    const aa = after[ai + 3] / 255;
    const cr = before[bi] * ba + 255 * (1 - ba) - (after[ai] * aa + 255 * (1 - aa));
    const cg =
      before[bi + 1] * ba + 255 * (1 - ba) - (after[ai + 1] * aa + 255 * (1 - aa));
    const cb =
      before[bi + 2] * ba + 255 * (1 - ba) - (after[ai + 2] * aa + 255 * (1 - aa));
    const dist = Math.sqrt(0.299 * cr * cr + 0.587 * cg * cg + 0.114 * cb * cb);
    return dist > threshold;
  }

  function findRegions(mask, width, height, cell, scale) {
    const cols = Math.ceil(width / cell);
    const rows = Math.ceil(height / cell);
    const cellChanged = new Int32Array(cols * rows);
    for (let y = 0; y < height; y++) {
      const cy = Math.floor(y / cell);
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        if (mask[rowOff + x]) cellChanged[cy * cols + Math.floor(x / cell)]++;
      }
    }
    // A cell counts when at least 0.5% of it changed (min 4 px), so a
    // blinking caret or clock digit doesn't become a "region" on its own
    // unless it really moved pixels.
    const active = new Uint8Array(cols * rows);
    for (let cy = 0; cy < rows; cy++) {
      for (let cx = 0; cx < cols; cx++) {
        const cw = Math.min(cell, width - cx * cell);
        const ch = Math.min(cell, height - cy * cell);
        const need = Math.max(4, Math.floor(cw * ch * 0.005));
        if (cellChanged[cy * cols + cx] >= need) active[cy * cols + cx] = 1;
      }
    }
    // Connected components (4-neighbour) over active cells.
    const seen = new Uint8Array(cols * rows);
    const regions = [];
    for (let i = 0; i < cols * rows; i++) {
      if (!active[i] || seen[i]) continue;
      const stack = [i];
      seen[i] = 1;
      let minCx = cols, maxCx = 0, minCy = rows, maxCy = 0, changed = 0;
      while (stack.length) {
        const cur = stack.pop();
        const cx = cur % cols;
        const cy = Math.floor(cur / cols);
        minCx = Math.min(minCx, cx); maxCx = Math.max(maxCx, cx);
        minCy = Math.min(minCy, cy); maxCy = Math.max(maxCy, cy);
        changed += cellChanged[cur];
        for (const [nx, ny] of [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]]) {
          if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
          const ni = ny * cols + nx;
          if (active[ni] && !seen[ni]) { seen[ni] = 1; stack.push(ni); }
        }
      }
      const x = minCx * cell;
      const y = minCy * cell;
      const w = Math.min(width, (maxCx + 1) * cell) - x;
      const h = Math.min(height, (maxCy + 1) * cell) - y;
      regions.push({
        x: Math.round(x * scale),
        y: Math.round(y * scale),
        width: Math.round(w * scale),
        height: Math.round(h * scale),
        changedPixels: changed,
        // Position as % of the frame — stable across DPR/viewport talk.
        leftPct: round1((x / width) * 100),
        topPct: round1((y / height) * 100),
        widthPct: round1((w / width) * 100),
        heightPct: round1((h / height) * 100),
      });
    }
    regions.sort((a, b) => b.changedPixels - a.changedPixels);
    return regions.slice(0, MAX_REGIONS);
  }

  function round1(n) {
    return Math.round(n * 10) / 10;
  }

  function pct(ratio) {
    const p = ratio * 100;
    if (p === 0) return "0%";
    if (p < 0.1) return "<0.1%";
    return `${round1(p)}%`;
  }

  // meta: { beforeUrl, beforeTitle, beforeAt, afterUrl, afterTitle,
  //         afterAt, viewport }
  function buildResult(compare, meta = {}) {
    meta = meta || {};
    const { mask, ...rest } = compare;
    void mask;
    const oneLine = (v) => String(v || "").replace(/\s+/g, " ").trim();
    return {
      kind: "bugpacket-visual-diff",
      version: 1,
      beforeUrl: oneLine(meta.beforeUrl),
      beforeTitle: oneLine(meta.beforeTitle),
      beforeAt: meta.beforeAt ?? null,
      afterUrl: oneLine(meta.afterUrl),
      afterTitle: oneLine(meta.afterTitle),
      afterAt: meta.afterAt ?? Date.now(),
      viewport: meta.viewport || null,
      ...rest,
      changedPercent: pct(compare.changedRatio),
    };
  }

  function summaryLine(result) {
    if (!result.changedPixels) {
      return "No visual changes detected (within tolerance).";
    }
    const n = result.regions.length;
    return (
      `${result.changedPercent} of pixels changed` +
      (n ? ` in ${n} region${n === 1 ? "" : "s"}` : "") +
      (result.sizeChanged ? " (image size changed)" : "")
    );
  }

  function buildVisualDiffMarkdown(result, { heading = true } = {}) {
    const lines = [];
    if (heading) lines.push("## Visual diff (before / after)", "");
    lines.push(
      `- **Before:** ${result.beforeTitle || "(untitled)"} — ${result.beforeUrl}` +
        (result.beforeAt ? ` (${new Date(result.beforeAt).toISOString()})` : "")
    );
    lines.push(
      `- **After:** ${result.afterTitle || "(untitled)"} — ${result.afterUrl}` +
        ` (${new Date(result.afterAt).toISOString()})`
    );
    lines.push(
      `- **Size:** ${result.beforeSize.width}×${result.beforeSize.height} → ` +
        `${result.afterSize.width}×${result.afterSize.height}` +
        (result.sizeChanged ? " (changed — non-overlapping area counts as changed)" : "")
    );
    lines.push(`- **Result:** ${summaryLine(result)}`);
    lines.push(
      `- **Method:** local pixel comparison in BugPacket, tolerance ` +
        `${result.threshold}/255 (anti-aliasing shimmer ignored); ` +
        `diff image highlights changed pixels in magenta`
    );
    if (result.regions.length) {
      lines.push("", "### Changed regions (largest first)", "");
      result.regions.forEach((r, i) => {
        lines.push(
          `${i + 1}. x=${r.x}, y=${r.y}, ${r.width}×${r.height}px ` +
            `(left ${r.leftPct}%, top ${r.topPct}%, w ${r.widthPct}%, h ${r.heightPct}%)`
        );
      });
    } else if (result.changedPixels) {
      lines.push(
        "",
        "Changed pixels are scattered (no region above the noise floor) — " +
          "often a clock, animation, or caret rather than a layout change."
      );
    }
    lines.push(
      "",
      "> Pixel diffs also fire on animations, clocks, ads, and lazy-loaded " +
        "content. Treat regions as pointers, not proof of a regression."
    );
    return lines.join("\n") + "\n";
  }

  return {
    DEFAULT_THRESHOLD,
    DEFAULT_CELL,
    MAX_REGIONS,
    compareImages,
    buildResult,
    summaryLine,
    buildVisualDiffMarkdown,
  };
});
