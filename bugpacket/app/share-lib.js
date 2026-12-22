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
// - Screenshots/images are never embedded (URLs are far too small);
//   use the evidence .zip bundle for images.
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
  const PBKDF2_ITERATIONS = 210000;
  const MAX_CIPHER_CHARS = 16000;
  const MAX_PLAIN_BYTES = 2000000;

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

  function buildPayload(input) {
    const { text, removed } = stripEmbeddedImages(input?.markdown);
    return {
      v: 1,
      kind: "bugpacket-report",
      title: String(input?.title || "BugPacket report").slice(0, 300),
      sourceUrl: String(input?.sourceUrl || "").slice(0, 500),
      createdAt: Number.isFinite(Number(input?.createdAt)) && input?.createdAt !== undefined && input?.createdAt !== null && input?.createdAt !== ""
        ? Number(input.createdAt)
        : Date.now(),
      markdown: text,
      imagesExcluded: removed,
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
        throw new Error("share payload too large");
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
    const payload = buildPayload(input);
    if (!payload.markdown.trim()) {
      const err = new Error("Nothing to share yet — record or check something first.");
      err.code = "share_empty";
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
    const url = `${baseUrl || SHARE_BASE_URL}#share=${parts.join(".")}`;
    if (url.length > MAX_SHARE_URL_LENGTH) {
      const err = new Error(
        "This report is too large for a share link " +
          `(${url.length.toLocaleString()} characters; limit ${MAX_SHARE_URL_LENGTH.toLocaleString()}). ` +
          "Copy the report instead, or save the evidence .zip for the full packet with screenshots."
      );
      err.code = "share_too_large";
      err.length = url.length;
      throw err;
    }
    return { url, mode: password ? "password" : "key", imagesExcluded: payload.imagesExcluded, length: url.length };
  }

  function parseShareParts(hash) {
    const match = String(hash || "").match(/#share=([A-Za-z0-9._-]+)/);
    if (!match) return null;
    const parts = match[1].split(".");
    if (parts[0] !== "1") return null;
    const [, mode, compFlag, saltPart, ivPart, cipherPart, keyPart] = parts;
    if (mode !== "k" && mode !== "p") return null;
    if (compFlag !== "0" && compFlag !== "1") return null;
    // v1 has fixed field sizes: 12-byte IV (16 b64url chars), 16-byte
    // salt (22), 32-byte key (43). Anything else is a damaged link,
    // not a variant to guess at — extra/missing parts included.
    if (!ivPart || ivPart.length !== 16 || !cipherPart || cipherPart.length > MAX_CIPHER_CHARS) return null;
    if (mode === "k") {
      if (parts.length !== 7 || saltPart !== "-" || !keyPart || keyPart.length !== 43) return null;
    } else {
      if (parts.length !== 6 || !saltPart || saltPart.length !== 22) return null;
    }
    return { mode, compressed: compFlag === "1", saltPart, ivPart, cipherPart, keyPart };
  }

  function shareNeedsPassword(hash) {
    const parts = parseShareParts(hash);
    return !!parts && parts.mode === "p";
  }

  function hasShare(hash) {
    return !!parseShareParts(hash);
  }

  // openShare(hash, password?) -> payload
  // Throws code "share_password_required" / "share_bad_password" /
  // "share_invalid" so the app page can prompt or explain.
  async function openShare(hash, password) {
    const parts = parseShareParts(hash);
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

  function standaloneHtmlReport(title, markdown, metaLines) {
    const safeTitle = escapeHtml(title || "BugPacket report");
    const meta = (metaLines || []).filter(Boolean).map((line) =>
      '<p class="meta">' + escapeHtml(line) + "</p>").join("");
    return "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n" +
      '<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">\n' +
      "<title>" + safeTitle + "</title>\n" +
      "<style>body{margin:0;background:#fbfaf8;color:#0b1220;font-family:-apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif}main{max-width:920px;margin:auto;padding:40px 24px 64px}.badge{display:inline-block;background:#ede9fe;color:#5b21b6;border-radius:999px;padding:4px 11px;font-size:12px;font-weight:700}h1{font-size:34px;letter-spacing:-.03em;line-height:1.15}.meta{color:#6b7280}.warn{background:#fffbeb;border:1px solid #fde68a;border-radius:12px;padding:12px 14px;color:#92400e}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#0b1220;color:#e2e8f0;border-radius:16px;padding:20px;font:14px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace}footer{color:#6b7280;font-size:13px;margin-top:24px}</style>\n" +
      "</head>\n<body>\n<main>\n<span class=\"badge\">BugPacket report · offline file</span>\n" +
      "<h1>" + safeTitle + "</h1>\n" + meta +
      '<p class="warn">Before forwarding this file, check it for customer names, emails, tokens or production data. This HTML file contains the text report only; screenshots are not included.</p>\n' +
      "<pre>" + escapeHtml(markdown) + "</pre>\n" +
      "<footer>Generated locally by BugPacket. This file has no scripts and loads nothing from the network.</footer>\n" +
      "</main>\n</body>\n</html>\n";
  }

  return {
    SHARE_BASE_URL,
    MAX_SHARE_URL_LENGTH,
    stripEmbeddedImages,
    escapeHtml,
    safeReportFilename,
    standaloneHtmlReport,
    buildPayload,
    createShareUrl,
    parseShareParts,
    shareNeedsPassword,
    hasShare,
    openShare,
  };
});
