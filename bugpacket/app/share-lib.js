// BugPacket — serverless share links (pure logic + WebCrypto).
//
// A share link carries an encrypted text report in the URL *fragment*
// (#share=...) of the BugPacket app page. Browsers never send the
// fragment to the server, so ondalume.com never receives the report.
// There is no account, no upload and no team sharing space.
//
// Honest limits (also stated in the UI):
// - Default mode puts the decryption key in the link itself, so anyone
//   who has the full link can open it. Encryption here only keeps the
//   report from being readable as plain text in the URL.
// - Optional password mode derives the key from a password that is NOT
//   in the link; share the password through a separate channel.
// - Without a server a link cannot expire or be revoked. Treat it like
//   sending the report itself. A server-backed expiring link is a
//   possible future Pro feature, not something this link pretends to be.
// - Screenshots/images are never embedded in share links (URLs are
//   far too small); use the evidence .zip bundle for images. The
//   direct #app= handoff may carry the accessibility highlight
//   screenshot (compressed, size-capped) so it is visible in the app
//   without an automatic download.
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.BugPacketShare = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const SHARE_BASE_URL = "https://ondalume.com/bugpacket/app/";
  // Many chat/mail apps mangle very long URLs; stay well under common
  // limits and fail kindly instead of producing a broken link.
  const MAX_SHARE_URL_LENGTH = 12000;
  // Direct extension -> app handoff opens in the user's own tab, so it
  // can carry far more than a chat-safe share link. Still cap it: URL
  // history is not a file store, and oversized reports fall back to
  // the evidence .zip / file-drop path.
  const MAX_APP_URL_LENGTH = 250000;
  const PBKDF2_ITERATIONS = 210000;
  const MAX_CIPHER_CHARS = 16000;
  const MAX_APP_CIPHER_CHARS = 260000;
  const MAX_PLAIN_BYTES = 2000000;
  const MAX_APP_IMAGE_CHARS = 220000;

  function b64urlEncode(bytes) {
    let bin = "";
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < view.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, view.subarray(i, i + 0x8000));
    }
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function b64urlDecode(text) {
    const b64 = String(text).replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // Strip embedded images (data: URLs) — they cannot fit in a link and
  // must not silently bloat or break it. Returns how many were removed
  // so the UI can point the user at the .zip bundle instead.
  function stripEmbeddedImages(markdown) {
    let removed = 0;
    const text = String(markdown || "").replace(
      /data:image\/[^\s\"')\]>]+/gi,
      () => {
        removed++;
        return "[image not included in share link — use the evidence .zip]";
      }
    );
    return { text, removed };
  }

  function sanitizeFiles(files) {
    if (!Array.isArray(files)) return { files: [], removed: 0 };
    let removed = 0;
    const out = [];
    for (const file of files.slice(0, 20)) {
      const name = String(file?.name || "").split(/[\/]/).pop().slice(0, 200);
      if (!/\.(md|txt|json)$/i.test(name)) continue;
      const stripped = stripEmbeddedImages(file?.text);
      removed += stripped.removed;
      if (!stripped.text.trim()) continue;
      out.push({ name, text: stripped.text });
    }
    return { files: out, removed };
  }

  // App-handoff images only (never share links): a small allowlist of
  // kinds and raster data URLs, hard-capped so a crafted payload
  // cannot smuggle arbitrary/oversized content into the app page.
  function sanitizeImages(images) {
    if (!Array.isArray(images)) return { images: [], removed: 0 };
    let removed = 0;
    const out = [];
    let total = 0;
    for (const image of images.slice(0, 3)) {
      const kind = String(image?.kind || "");
      const dataUrl = String(image?.dataUrl || "");
      const name = String(image?.name || "image.png").split(/[\\/]/).pop().slice(0, 200);
      if (
        kind !== "accessibility-highlight" ||
        !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(dataUrl) ||
        dataUrl.length > MAX_APP_IMAGE_CHARS ||
        total + dataUrl.length > MAX_APP_IMAGE_CHARS
      ) {
        removed++;
        continue;
      }
      total += dataUrl.length;
      out.push({ name, kind, dataUrl });
    }
    return { images: out, removed };
  }

  function buildPayload(input, opts) {
    const { text, removed } = stripEmbeddedImages(input?.markdown);
    const extra = sanitizeFiles(input?.files);
    const images = opts?.allowImages
      ? sanitizeImages(input?.images)
      : { images: [], removed: Array.isArray(input?.images) ? input.images.length : 0 };
    return {
      v: 1,
      kind: "bugpacket-report",
      title: String(input?.title || "BugPacket report").slice(0, 300),
      sourceUrl: String(input?.sourceUrl || "").slice(0, 500),
      createdAt: Number.isFinite(Number(input?.createdAt)) && input?.createdAt !== undefined && input?.createdAt !== null && input?.createdAt !== ""
        ? Number(input.createdAt)
        : Date.now(),
      markdown: text,
      files: extra.files,
      images: images.images,
      imagesExcluded: removed + extra.removed + images.removed,
    };
  }

  async function gzip(bytes) {
    if (typeof CompressionStream === "undefined") return null;
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
      return null;
    }
  }

  async function gunzip(bytes) {
    // Stream with a hard cap: a crafted link must not expand a few KB
    // of gzip into hundreds of MB in the recipient's tab.
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_PLAIN_BYTES) {
        try { await reader.cancel(); } catch {}
        throw new Error("This report is too large for a share link. Use Copy report or Save as .zip instead — nothing was counted.");
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
    return out;
  }

  async function deriveKey(password, salt) {
    const material = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]
    );
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  // createShareUrl({ markdown, title, sourceUrl, createdAt, password? }, base?)
  // -> { url, mode: "key"|"password", imagesExcluded, length }
  // Throws Error with code "share_too_large" when the report cannot fit.
  async function createShareUrl(input, baseUrl) {
    return createFragmentUrl(input, baseUrl, {
      fragment: "share",
      maxLength: MAX_SHARE_URL_LENGTH,
      tooLargeCode: "share_too_large",
      emptyCode: "share_empty",
      emptyMessage: "Nothing to share yet — record or check something first.",
      tooLargeMessage: (length) =>
        "This report is too large for a share link " +
        `(${length.toLocaleString()} characters; limit ${MAX_SHARE_URL_LENGTH.toLocaleString()}). ` +
        "Copy the report instead, or save the evidence .zip for the full packet with screenshots.",
    });
  }

  // createAppUrl({ markdown, files?, title, sourceUrl, createdAt }, base?)
  // Direct extension -> app handoff: same encrypted fragment encoding,
  // distinct #app= fragment so the app treats it as the user's own
  // report (opened like dropped files), not a recipient share view.
  async function createAppUrl(input, baseUrl) {
    return createFragmentUrl({ ...input, password: "" }, baseUrl, {
      fragment: "app",
      allowImages: true,
      maxLength: MAX_APP_URL_LENGTH,
      tooLargeCode: "app_too_large",
      emptyCode: "app_empty",
      emptyMessage: "Nothing to open in the app yet — record or check something first.",
      tooLargeMessage: (length) =>
        "This report is too large to open directly in the app " +
        `(${length.toLocaleString()} characters; limit ${MAX_APP_URL_LENGTH.toLocaleString()}). ` +
        "Save the evidence .zip instead, then drop its report files into the app — nothing was counted.",
    });
  }

  async function createFragmentUrl(input, baseUrl, opts) {
    const payload = buildPayload(input, { allowImages: !!opts.allowImages });
    if (!payload.markdown.trim() && !payload.files.length) {
      const err = new Error(opts.emptyMessage);
      err.code = opts.emptyCode;
      throw err;
    }
    const plain = new TextEncoder().encode(JSON.stringify(payload));
    const compressed = await gzip(plain);
    const body = compressed && compressed.length < plain.length ? compressed : plain;
    const compFlag = body === compressed ? "1" : "0";

    const iv = crypto.getRandomValues(new Uint8Array(12));
    const password = String(input?.password || "");
    let mode, saltPart = "-", keyPart = null, key;
    if (password) {
      mode = "p";
      const salt = crypto.getRandomValues(new Uint8Array(16));
      saltPart = b64urlEncode(salt);
      key = await deriveKey(password, salt);
    } else {
      mode = "k";
      key = await crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]
      );
      keyPart = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", key)));
    }
    const cipher = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, body)
    );
    const parts = ["1", mode, compFlag, saltPart, b64urlEncode(iv), b64urlEncode(cipher)];
    if (keyPart) parts.push(keyPart);
    const url = `${baseUrl || SHARE_BASE_URL}#${opts.fragment}=${parts.join(".")}`;
    if (url.length > opts.maxLength) {
      const err = new Error(opts.tooLargeMessage(url.length));
      err.code = opts.tooLargeCode;
      err.length = url.length;
      throw err;
    }
    return { url, mode: password ? "password" : "key", imagesExcluded: payload.imagesExcluded, imagesIncluded: payload.images.length, length: url.length };
  }

  function parseFragmentParts(hash, fragment) {
    const match = String(hash || "").match(
      new RegExp("#" + fragment + "=([A-Za-z0-9._-]+)")
    );
    if (!match) return null;
    const parts = match[1].split(".");
    if (parts[0] !== "1") return null;
    const [, mode, compFlag, saltPart, ivPart, cipherPart, keyPart] = parts;
    if (mode !== "k" && mode !== "p") return null;
    if (compFlag !== "0" && compFlag !== "1") return null;
    // v1 has fixed field sizes: 12-byte IV (16 b64url chars), 16-byte
    // salt (22), 32-byte key (43). Anything else is a damaged link,
    // not a variant to guess at — extra/missing parts included.
    const maxCipher = fragment === "app" ? MAX_APP_CIPHER_CHARS : MAX_CIPHER_CHARS;
    if (!ivPart || ivPart.length !== 16 || !cipherPart || cipherPart.length > maxCipher) return null;
    if (mode === "k") {
      if (parts.length !== 7 || saltPart !== "-" || !keyPart || keyPart.length !== 43) return null;
    } else {
      if (parts.length !== 6 || !saltPart || saltPart.length !== 22) return null;
    }
    return { mode, compressed: compFlag === "1", saltPart, ivPart, cipherPart, keyPart };
  }

  function parseShareParts(hash) {
    return parseFragmentParts(hash, "share");
  }

  function parseAppParts(hash) {
    const parts = parseFragmentParts(hash, "app");
    // App handoff is key-mode only; password mode belongs to shares.
    return parts && parts.mode === "k" ? parts : null;
  }

  function shareNeedsPassword(hash) {
    const parts = parseShareParts(hash);
    return !!parts && parts.mode === "p";
  }

  function hasShare(hash) {
    return !!parseShareParts(hash);
  }

  function hasApp(hash) {
    return !!parseAppParts(hash);
  }

  // openShare(hash, password?) -> payload
  // Throws code "share_password_required" / "share_bad_password" /
  // "share_invalid" so the app page can prompt or explain.
  async function openShare(hash, password) {
    return openFragment(hash, password, "share");
  }

  async function openApp(hash) {
    return openFragment(hash, "", "app");
  }

  async function openFragment(hash, password, fragment) {
    const parts = fragment === "app" ? parseAppParts(hash) : parseShareParts(hash);
    if (!parts) {
      const err = new Error("This share link is incomplete or damaged.");
      err.code = "share_invalid";
      throw err;
    }
    let key;
    try {
    if (parts.mode === "p") {
      if (!password) {
        const err = new Error("This share link is password-protected.");
        err.code = "share_password_required";
        throw err;
      }
      key = await deriveKey(String(password), b64urlDecode(parts.saltPart));
    } else {
      if (!parts.keyPart) {
        const err = new Error("This share link is missing its key.");
        err.code = "share_invalid";
        throw err;
      }
      key = await crypto.subtle.importKey(
        "raw", b64urlDecode(parts.keyPart), { name: "AES-GCM" }, false, ["decrypt"]
      );
    }
    } catch (caught) {
      if (caught && typeof caught.code === "string" && caught.code.startsWith("share_")) throw caught;
      const err = new Error("This share link is incomplete or damaged.");
      err.code = "share_invalid";
      throw err;
    }
    let plain;
    try {
      plain = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: b64urlDecode(parts.ivPart) },
          key,
          b64urlDecode(parts.cipherPart)
        )
      );
    } catch {
      const err = new Error(
        parts.mode === "p"
          ? "That password didn't open this link. Check it and try again."
          : "This share link could not be opened — it may have been truncated when it was sent."
      );
      err.code = parts.mode === "p" ? "share_bad_password" : "share_invalid";
      throw err;
    }
    let payload;
    try {
      const bytes = parts.compressed ? await gunzip(plain) : plain;
      payload = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      const err = new Error("This share link is incomplete or damaged.");
      err.code = "share_invalid";
      throw err;
    }
    if (!payload || payload.kind !== "bugpacket-report" || typeof payload.markdown !== "string" || payload.markdown.length > MAX_PLAIN_BYTES) {
      const err = new Error("This share link does not contain a BugPacket report.");
      err.code = "share_invalid";
      throw err;
    }
    return {
      v: 1,
      kind: "bugpacket-report",
      title: String(payload.title || "BugPacket report").slice(0, 300),
      sourceUrl: /^https?:\/\//i.test(String(payload.sourceUrl || "")) ? String(payload.sourceUrl).slice(0, 500) : "",
      createdAt: Number.isFinite(Number(payload.createdAt)) ? Number(payload.createdAt) : null,
      markdown: payload.markdown,
      files: sanitizeFiles(payload.files).files.filter(
        (file) => file.text.length <= MAX_PLAIN_BYTES
      ),
      // Images ride only on the direct app handoff, never share links.
      images: fragment === "app" ? sanitizeImages(payload.images).images : [],
      imagesExcluded: Math.max(0, Math.min(10000, Math.floor(Number(payload.imagesExcluded) || 0))),
    };
  }


  // Self-contained offline HTML report. Every interpolated value is
  // HTML-escaped and the document carries a CSP that blocks scripts
  // and network loads, so a crafted report cannot inject markup.
  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function safeReportFilename(title) {
    const base = String(title || "bugpacket-report").toLowerCase()
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
    return (base || "bugpacket-report") + ".html";
  }

  // Minimal safe Markdown renderer for the offline report: everything is
  // HTML-escaped first, then block/inline structure is added around the
  // escaped text. Links are only emitted for http(s) URLs.
  function renderInline(text) {
    var codes = [];
    var s = escapeHtml(text).replace(/`([^`]+)`/g, function (m, c) {
      codes.push(c); return "\u0000" + (codes.length - 1) + "\u0000";
    });
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" rel="noopener noreferrer">$1</a>');
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g,
      '$1<a href="$2" rel="noopener noreferrer">$2</a>');
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    s = s.replace(/\u0000(\d+)\u0000/g, function (m, i) {
      return "<code>" + codes[Number(i)] + "</code>";
    });
    return s;
  }

  function renderMarkdown(markdown) {
    var lines = String(markdown == null ? "" : markdown).replace(/\r\n?/g, "\n").split("\n");
    var out = [], i = 0;
    function isTableSep(l) { return /^\s*\|?[\s:|-]+\|?\s*$/.test(l) && l.indexOf("-") >= 0; }
    function cells(l) {
      return l.trim().replace(/^\||\|$/g, "").split("|").map(function (c) { return c.trim(); });
    }
    while (i < lines.length) {
      var line = lines[i];
      if (/^\s*$/.test(line)) { i++; continue; }
      var fence = line.match(/^\s*```/);
      if (fence) {
        var buf = []; i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
        i++;
        out.push("<pre><code>" + escapeHtml(buf.join("\n")) + "</code></pre>");
        continue;
      }
      var h = line.match(/^(#{1,6})\s+(.*)$/);
      if (h) {
        var lvl = Math.min(6, h[1].length + 1);
        out.push("<h" + lvl + ">" + renderInline(h[2].trim()) + "</h" + lvl + ">");
        i++; continue;
      }
      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push("<hr>"); i++; continue; }
      if (line.indexOf("|") >= 0 && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        var head = cells(line); i += 2; var rows = [];
        while (i < lines.length && lines[i].indexOf("|") >= 0 && lines[i].trim()) rows.push(cells(lines[i++]));
        out.push("<div class=\"table-wrap\"><table><thead><tr>" +
          head.map(function (c) { return "<th>" + renderInline(c) + "</th>"; }).join("") +
          "</tr></thead><tbody>" +
          rows.map(function (r) {
            return "<tr>" + head.map(function (_, j) {
              return "<td>" + renderInline(r[j] || "") + "</td>";
            }).join("") + "</tr>";
          }).join("") + "</tbody></table></div>");
        continue;
      }
      var ul = line.match(/^(\s*)[-*+]\s+(.*)$/);
      var ol = line.match(/^(\s*)\d+[.)]\s+(.*)$/);
      if (ul || ol) {
        var ordered = !!ol, items = [];
        while (i < lines.length) {
          var m = ordered ? lines[i].match(/^\s*\d+[.)]\s+(.*)$/)
                          : lines[i].match(/^\s*[-*+]\s+(.*)$/);
          if (!m) break;
          var item = m[1]; i++;
          while (i < lines.length && /^\s{2,}\S/.test(lines[i]) &&
                 !/^\s*[-*+]\s+/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i])) {
            item += " " + lines[i].trim(); i++;
          }
          items.push("<li>" + renderInline(item) + "</li>");
        }
        out.push((ordered ? "<ol>" : "<ul>") + items.join("") + (ordered ? "</ol>" : "</ul>"));
        continue;
      }
      if (/^\s*>\s?/.test(line)) {
        var q = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ""));
        out.push("<blockquote>" + renderInline(q.join(" ")) + "</blockquote>");
        continue;
      }
      var para = [line.trim()]; i++;
      while (i < lines.length && lines[i].trim() &&
             !/^(#{1,6})\s+/.test(lines[i]) && !/^\s*[-*+]\s+/.test(lines[i]) &&
             !/^\s*\d+[.)]\s+/.test(lines[i]) && !/^\s*```/.test(lines[i]) &&
             !(lines[i].indexOf("|") >= 0 && i + 1 < lines.length && isTableSep(lines[i + 1]))) {
        para.push(lines[i].trim()); i++;
      }
      out.push("<p>" + renderInline(para.join(" ")) + "</p>");
    }
    return out.join("\n");
  }

  function standaloneHtmlReport(title, markdown, metaLines) {
    const safeTitle = escapeHtml(title || "BugPacket report");
    const meta = (metaLines || []).filter(Boolean).map((line) =>
      '<p class="meta">' + escapeHtml(line) + "</p>").join("");
    var css = [
      "*{box-sizing:border-box}",
      "body{margin:0;background:#f4f2ee;color:#172033;font:16px/1.65 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif}",
      "main{max-width:860px;margin:32px auto 56px;background:#fff;border:1px solid #e7e2d9;border-radius:20px;padding:40px 44px 36px;box-shadow:0 12px 32px rgba(23,32,51,.06)}",
      "@media(max-width:640px){main{margin:0;border:0;border-radius:0;padding:28px 20px}}",
      ".badge{display:inline-block;background:#ede9fe;color:#5b21b6;border-radius:999px;padding:4px 12px;font-size:12px;font-weight:700;letter-spacing:.02em}",
      "h1{font-size:32px;line-height:1.2;letter-spacing:-.02em;margin:16px 0 8px}",
      "h2{font-size:23px;margin:34px 0 10px;padding-top:22px;border-top:1px solid #eee9e0;letter-spacing:-.01em}",
      "h3{font-size:18px;margin:26px 0 8px}h4,h5,h6{font-size:16px;margin:20px 0 6px}",
      "p{margin:10px 0;overflow-wrap:anywhere}.meta{color:#6b7280;font-size:14px;margin:2px 0}",
      ".warn{background:#fffbeb;border:1px solid #fde68a;border-radius:12px;padding:12px 14px;color:#92400e;font-size:14px;margin:20px 0 6px}",
      "ul,ol{margin:10px 0;padding-left:26px}li{margin:5px 0}li::marker{color:#7c5cd6;font-weight:700}",
      "code{background:#f1eefb;color:#4c1d95;border-radius:6px;padding:1px 6px;font:13.5px ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}",
      "pre{background:#0b1220;color:#e2e8f0;border-radius:14px;padding:18px 20px;overflow:auto}",
      "pre code{background:none;color:inherit;padding:0;font-size:13.5px;line-height:1.6}",
      "a{color:#5b21b6;text-decoration-color:#c4b5fd;text-underline-offset:2px;overflow-wrap:anywhere}",
      "blockquote{margin:14px 0;padding:10px 16px;border-left:4px solid #c4b5fd;background:#faf8ff;color:#374151;border-radius:0 10px 10px 0}",
      "hr{border:0;border-top:1px solid #eee9e0;margin:28px 0}",
      ".table-wrap{overflow-x:auto;margin:14px 0}table{border-collapse:collapse;width:100%;font-size:14.5px}",
      "th{background:#f7f4ff;text-align:left;font-weight:700}th,td{border:1px solid #e7e2d9;padding:8px 12px;vertical-align:top}",
      "tr:nth-child(even) td{background:#fcfbfa}",
      "footer{color:#6b7280;font-size:13px;margin-top:36px;padding-top:18px;border-top:1px solid #eee9e0}",
      "@media print{body{background:#fff}main{box-shadow:none;border:0;margin:0;max-width:none}.warn{display:none}}"
    ].join("");
    return "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n" +
      '<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">\n' +
      "<title>" + safeTitle + "</title>\n<style>" + css + "</style>\n" +
      "</head>\n<body>\n<main>\n<span class=\"badge\">BugPacket report · offline file</span>\n" +
      "<h1>" + safeTitle + "</h1>\n" + meta +
      '<p class="warn">Before forwarding this file, check it for customer names, emails, tokens or production data. This HTML file contains the text report only; screenshots are not included.</p>\n' +
      '<article class="report">\n' + renderMarkdown(markdown) + "\n</article>\n" +
      "<footer>Generated locally by BugPacket. This file has no scripts and loads nothing from the network.</footer>\n" +
      "</main>\n</body>\n</html>\n";
  }
  return {
    SHARE_BASE_URL,
    MAX_SHARE_URL_LENGTH,
    MAX_APP_URL_LENGTH,
    stripEmbeddedImages,
    sanitizeImages,
    MAX_APP_IMAGE_CHARS,
    escapeHtml,
    safeReportFilename,
    standaloneHtmlReport,
    renderMarkdown,
    buildPayload,
    createShareUrl,
    createAppUrl,
    parseShareParts,
    parseAppParts,
    shareNeedsPassword,
    hasShare,
    hasApp,
    openShare,
    openApp,
  };
});
