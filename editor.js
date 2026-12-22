// BugPacket — annotation + redaction editor.
//
// One ordered action stack holds blur regions and annotations. The canvas
// is redrawn from the pristine screenshot plus the action list, so undo is
// exact and editing stays non-destructive until export. Download, copy,
// and bundle handoff all read the flattened canvas, so annotations and
// pixelation are burned into the exported PNG.
(() => {
  const AC = globalThis.ACEvidence;
  const canvas = document.getElementById("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const dragRect = document.getElementById("drag-rect");
  const statusEl = document.getElementById("status");
  const textInput = document.getElementById("annotation-text");
  const widthSelect = document.getElementById("stroke-width");
  const toolButtons = [...document.querySelectorAll("[data-tool]")];
  const colorButtons = [...document.querySelectorAll("[data-color]")];
  const buttons = {
    undo: document.getElementById("btn-undo"),
    clear: document.getElementById("btn-clear"),
    download: document.getElementById("btn-download"),
    copy: document.getElementById("btn-copy"),
    bundle: document.getElementById("btn-bundle"),
  };

  let originalImage = null;
  let sourceTabId = null;
  let activeTool = "blur";
  let activeColor = "#dc2626";
  const actions = [];
  let dragStart = null;
  let previewAction = null;

  function setStatus(message, kind = "") {
    statusEl.textContent = message;
    statusEl.className = kind;
  }

  function actionCounts() {
    const blur = actions.filter((a) => a.type === "blur").length;
    return { blur, annotations: actions.length - blur, total: actions.length };
  }

  function describeActions() {
    const { blur, annotations, total } = actionCounts();
    if (!total) return "No edits applied.";
    const parts = [];
    if (blur) parts.push(`${blur} pixelated region${blur === 1 ? "" : "s"}`);
    if (annotations) parts.push(`${annotations} annotation${annotations === 1 ? "" : "s"}`);
    return `${parts.join(" and ")} applied. Download, copy, or use it in the evidence bundle.`;
  }

  function refreshButtons() {
    const ready = !!originalImage;
    buttons.download.disabled = !ready;
    buttons.copy.disabled = !ready;
    buttons.bundle.disabled = !ready;
    buttons.undo.disabled = !ready || actions.length === 0;
    buttons.clear.disabled = !ready || actions.length === 0;
  }

  function strokeWidth(action) {
    const base = Math.max(4, canvas.width / 420);
    return base * (action.widthScale || 1);
  }

  function drawArrow(action) {
    const width = strokeWidth(action);
    const angle = Math.atan2(action.y2 - action.y, action.x2 - action.x);
    const head = Math.max(18, width * 4.2);
    ctx.save();
    ctx.strokeStyle = action.color;
    ctx.fillStyle = action.color;
    ctx.lineWidth = width;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(action.x, action.y);
    ctx.lineTo(action.x2, action.y2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(action.x2, action.y2);
    ctx.lineTo(
      action.x2 - head * Math.cos(angle - Math.PI / 7),
      action.y2 - head * Math.sin(angle - Math.PI / 7)
    );
    ctx.lineTo(
      action.x2 - head * Math.cos(angle + Math.PI / 7),
      action.y2 - head * Math.sin(angle + Math.PI / 7)
    );
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function drawText(action) {
    const fontSize = Math.max(28, canvas.width / 42) * (action.widthScale || 1);
    ctx.save();
    ctx.font = `700 ${fontSize}px -apple-system, "Segoe UI", Roboto, sans-serif`;
    ctx.textBaseline = "top";
    const paddingX = fontSize * 0.38;
    const paddingY = fontSize * 0.24;
    const textWidth = ctx.measureText(action.text).width;
    const boxWidth = Math.min(canvas.width - action.x, textWidth + paddingX * 2);
    const boxHeight = fontSize + paddingY * 2;
    const x = Math.max(0, Math.min(action.x, canvas.width - boxWidth));
    const y = Math.max(0, Math.min(action.y, canvas.height - boxHeight));
    ctx.fillStyle = "rgba(255,255,255,0.94)";
    ctx.strokeStyle = action.color;
    ctx.lineWidth = Math.max(3, strokeWidth(action) * 0.75);
    ctx.beginPath();
    ctx.roundRect(x, y, boxWidth, boxHeight, Math.min(14, fontSize * 0.35));
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = action.color;
    ctx.fillText(action.text, x + paddingX, y + paddingY, boxWidth - paddingX * 2);
    ctx.restore();
  }

  function drawMarker(action) {
    const radius = Math.max(24, canvas.width / 52) * (0.85 + (action.widthScale || 1) * 0.15);
    ctx.save();
    ctx.fillStyle = action.color;
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = Math.max(4, radius * 0.16);
    ctx.beginPath();
    ctx.arc(action.x, action.y, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#fff";
    ctx.font = `800 ${radius * 1.05}px -apple-system, "Segoe UI", Roboto, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(action.number), action.x, action.y + radius * 0.04);
    ctx.restore();
  }

  function drawAction(action) {
    if (action.type === "blur") {
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      AC.pixelateImageData(imageData.data, canvas.width, canvas.height, action);
      ctx.putImageData(imageData, 0, 0);
      return;
    }
    if (action.type === "rect") {
      ctx.save();
      ctx.strokeStyle = action.color;
      ctx.lineWidth = strokeWidth(action);
      ctx.lineJoin = "round";
      ctx.strokeRect(action.x, action.y, action.width, action.height);
      ctx.restore();
      return;
    }
    if (action.type === "arrow") drawArrow(action);
    else if (action.type === "text") drawText(action);
    else if (action.type === "marker") drawMarker(action);
  }

  function redraw() {
    if (!originalImage) return;
    ctx.drawImage(originalImage, 0, 0);
    for (const action of actions) drawAction(action);
    if (previewAction) drawAction(previewAction);
  }

  function setTool(tool) {
    activeTool = tool;
    for (const button of toolButtons) {
      const selected = button.dataset.tool === tool;
      button.classList.toggle("active", selected);
      button.setAttribute("aria-pressed", String(selected));
    }
    canvas.style.cursor = tool === "text" || tool === "marker" ? "copy" : "crosshair";
    if (tool === "text") textInput.focus();
  }

  for (const button of toolButtons) {
    button.addEventListener("click", () => setTool(button.dataset.tool));
  }
  for (const button of colorButtons) {
    button.addEventListener("click", () => {
      activeColor = button.dataset.color;
      for (const other of colorButtons) {
        const selected = other === button;
        other.classList.toggle("active", selected);
        other.setAttribute("aria-pressed", String(selected));
      }
    });
  }

  document.addEventListener("keydown", (event) => {
    if (event.target.matches("input, textarea, select")) return;
    const key = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && key === "z") {
      event.preventDefault();
      buttons.undo.click();
    } else if (key === "b") setTool("blur");
    else if (key === "r") setTool("rect");
    else if (key === "a") setTool("arrow");
    else if (key === "t") setTool("text");
    else if (key === "m") setTool("marker");
  });

  function toImageCoords(event) {
    const box = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - box.left) / box.width) * canvas.width,
      y: ((event.clientY - box.top) / box.height) * canvas.height,
      cssX: event.clientX - box.left,
      cssY: event.clientY - box.top,
    };
  }

  function normalizedRect(a, b) {
    return {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      width: Math.abs(b.x - a.x),
      height: Math.abs(b.y - a.y),
    };
  }

  function currentStyle() {
    return { color: activeColor, widthScale: Number(widthSelect.value) || 1 };
  }

  function makeDragAction(start, end) {
    if (activeTool === "arrow") {
      return { type: "arrow", x: start.x, y: start.y, x2: end.x, y2: end.y, ...currentStyle() };
    }
    return { type: activeTool, ...normalizedRect(start, end), ...currentStyle() };
  }

  function nextMarkerNumber() {
    return actions.filter((a) => a.type === "marker").length + 1;
  }

  function commitAction(action) {
    actions.push(action);
    previewAction = null;
    redraw();
    refreshButtons();
    setStatus(describeActions(), "ok");
  }

  canvas.addEventListener("pointerdown", (event) => {
    if (!originalImage) return;
    const point = toImageCoords(event);
    canvas.setPointerCapture(event.pointerId);

    if (activeTool === "marker") {
      commitAction({
        type: "marker",
        x: point.x,
        y: point.y,
        number: nextMarkerNumber(),
        ...currentStyle(),
      });
      return;
    }
    if (activeTool === "text") {
      const text = textInput.value.trim();
      if (!text) {
        setStatus("Type a text label first, then click where it should go.", "error");
        textInput.focus();
        return;
      }
      commitAction({ type: "text", x: point.x, y: point.y, text, ...currentStyle() });
      textInput.select();
      return;
    }

    dragStart = point;
    previewAction = makeDragAction(point, point);
    if (activeTool === "blur" || activeTool === "rect") {
      dragRect.hidden = false;
      dragRect.style.left = `${point.cssX}px`;
      dragRect.style.top = `${point.cssY}px`;
      dragRect.style.width = "0px";
      dragRect.style.height = "0px";
      dragRect.style.borderColor = activeTool === "rect" ? activeColor : "";
      dragRect.style.background = activeTool === "rect" ? "transparent" : "";
    }
  });

  canvas.addEventListener("pointermove", (event) => {
    if (!dragStart) return;
    const now = toImageCoords(event);
    previewAction = makeDragAction(dragStart, now);
    if (activeTool === "arrow") {
      redraw();
      return;
    }
    dragRect.style.left = `${Math.min(dragStart.cssX, now.cssX)}px`;
    dragRect.style.top = `${Math.min(dragStart.cssY, now.cssY)}px`;
    dragRect.style.width = `${Math.abs(now.cssX - dragStart.cssX)}px`;
    dragRect.style.height = `${Math.abs(now.cssY - dragStart.cssY)}px`;
  });

  canvas.addEventListener("pointerup", (event) => {
    if (!dragStart) return;
    const end = toImageCoords(event);
    const action = makeDragAction(dragStart, end);
    dragStart = null;
    dragRect.hidden = true;
    dragRect.style.borderColor = "";
    dragRect.style.background = "";

    const tooSmall =
      action.type === "arrow"
        ? Math.hypot(action.x2 - action.x, action.y2 - action.y) < 8
        : action.width < 4 || action.height < 4;
    if (tooSmall) {
      previewAction = null;
      redraw();
      return;
    }
    commitAction(action);
  });

  canvas.addEventListener("pointercancel", () => {
    dragStart = null;
    previewAction = null;
    dragRect.hidden = true;
    redraw();
  });

  buttons.undo.addEventListener("click", () => {
    actions.pop();
    redraw();
    refreshButtons();
    setStatus(actions.length ? describeActions() : "All edits undone.");
  });

  buttons.clear.addEventListener("click", () => {
    actions.length = 0;
    redraw();
    refreshButtons();
    setStatus("All edits cleared.");
  });

  function canvasBlob() {
    return new Promise((resolve, reject) =>
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("Could not encode PNG."))),
        "image/png"
      )
    );
  }

  function downloadFilename() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    const stamp =
      `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
      `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}` +
      `-${String(d.getMilliseconds()).padStart(3, "0")}`;
    const suffix = crypto
      .getRandomValues(new Uint32Array(1))[0]
      .toString(36)
      .padStart(6, "0")
      .slice(-6);
    return `bugpacket-annotated-${stamp}-${suffix}.png`;
  }

  buttons.download.addEventListener("click", async () => {
    try {
      const blob = await canvasBlob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = downloadFilename();
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setStatus("Downloaded the edited PNG.", "ok");
    } catch (err) {
      setStatus(err.message, "error");
    }
  });

  buttons.copy.addEventListener("click", async () => {
    try {
      const blob = await canvasBlob();
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      setStatus("Copied the edited image to your clipboard.", "ok");
    } catch (err) {
      setStatus(`Clipboard copy failed: ${err.message}`, "error");
    }
  });

  buttons.bundle.addEventListener("click", async () => {
    try {
      const res = await chrome.runtime.sendMessage({
        type: "ac:editor-save-image",
        dataUrl: canvas.toDataURL("image/png"),
        sourceTabId,
      });
      if (!res?.ok) throw new Error(res?.error || "Could not save the image.");
      setStatus(
        "Saved. Go back to the original tab and choose “Export evidence " +
          "bundle” — this edited screenshot will be used instead of a fresh capture.",
        "ok"
      );
    } catch (err) {
      setStatus(err.message, "error");
    }
  });

  // ------------------------------------------------------------ load image
  (async () => {
    try {
      const res = await chrome.runtime.sendMessage({ type: "ac:editor-get-image" });
      if (!res?.ok) throw new Error(res?.error || "No screenshot waiting.");
      sourceTabId = res.sourceTabId;
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error("Could not load the screenshot."));
        img.src = res.dataUrl;
      });
      originalImage = img;
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      redraw();
      refreshButtons();
      setStatus(
        `Screenshot loaded (${img.naturalWidth}×${img.naturalHeight}). ` +
          `Blur sensitive areas, or choose Box, Arrow, Text, or Step to annotate.`
      );
    } catch (err) {
      setStatus(
        `${err.message} Open the popup on the page you want to capture and ` +
          `choose “Capture, annotate & redact”.`,
        "error"
      );
    }
  })();
})();
