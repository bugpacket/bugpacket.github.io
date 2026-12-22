// BugPacket — local MCP bridge client (background service worker).
//
// Connects OUT to a bridge server the user runs on their own machine
// (bugpacket-mcp, ws://127.0.0.1:<port>) because extensions cannot listen
// for connections. The bridge exposes the evidence to a local AI agent
// over MCP stdio. Nothing here talks to the cloud: the only socket this
// file ever opens is to 127.0.0.1, and only after the user pairs with a
// token the bridge printed in their terminal.
//
// MV3 service workers are killed when idle. Chrome keeps a worker alive
// while a WebSocket is active, and our 20s JSON ping counts as activity;
// if the worker still restarts, settings persist in chrome.storage.local
// and we reconnect on startup with backoff. The popup always shows the
// real connection state.

(function () {
  "use strict";

  const DEFAULT_PORT = 47821;
  const PING_INTERVAL_MS = 20000;
  const CONNECT_TIMEOUT_MS = 5000;
  const ACK_TIMEOUT_MS = 10000;
  const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];

  let socket = null;
  let state = "disconnected"; // disconnected | connecting | connected | error
  let lastError = "";
  let lastSentAt = null;
  let settings = { port: DEFAULT_PORT, token: "", enabled: false };
  let pingTimer = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let manualDisconnect = false;
  const pendingAcks = new Map(); // id -> {resolve, reject, timer}

  function status() {
    return {
      state,
      connected: state === "connected",
      port: settings.port,
      enabled: settings.enabled,
      hasToken: !!settings.token,
      lastError,
      lastSentAt,
    };
  }

  async function loadSettings() {
    try {
      const stored = await chrome.storage.local.get("acBridgeSettings");
      const s = stored?.acBridgeSettings || {};
      settings = {
        port: normalizePort(s.port),
        token: String(s.token || ""),
        enabled: !!s.enabled,
      };
    } catch {
      /* keep defaults */
    }
    return settings;
  }

  function normalizePort(port) {
    const n = Number(port);
    return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : DEFAULT_PORT;
  }

  async function saveSettings(next) {
    settings = {
      port: normalizePort(next.port ?? settings.port),
      token: String(next.token ?? settings.token ?? "").trim(),
      enabled: !!next.enabled,
    };
    await chrome.storage.local.set({ acBridgeSettings: settings });
    return settings;
  }

  function clearTimers() {
    if (pingTimer) clearInterval(pingTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    pingTimer = null;
    reconnectTimer = null;
  }

  function rejectPending(error) {
    for (const [, pending] of pendingAcks) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    pendingAcks.clear();
  }

  function scheduleReconnect() {
    if (manualDisconnect || !settings.enabled || reconnectTimer) return;
    const delay = BACKOFF_MS[Math.min(reconnectAttempt, BACKOFF_MS.length - 1)];
    reconnectAttempt++;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect().catch(() => {});
    }, delay);
  }

  function connect() {
    if (state === "connected" || state === "connecting") {
      return Promise.resolve(status());
    }
    if (!settings.token) {
      state = "error";
      lastError = "Enter the pairing token printed by the bridge first.";
      return Promise.reject(new Error(lastError));
    }
    manualDisconnect = false;
    state = "connecting";
    lastError = "";

    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        fn(value);
      };
      const connectTimer = setTimeout(() => {
        try {
          socket?.close();
        } catch {
          /* ignore */
        }
        state = "error";
        lastError =
          `Could not reach the bridge at ws://127.0.0.1:${settings.port}. ` +
          "Is bugpacket-mcp running?";
        settle(reject, new Error(lastError));
        scheduleReconnect();
      }, CONNECT_TIMEOUT_MS);

      let ws;
      try {
        ws = new WebSocket(`ws://127.0.0.1:${settings.port}`);
      } catch (err) {
        state = "error";
        lastError = String(err?.message || err);
        settle(reject, new Error(lastError));
        return;
      }
      socket = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: "hello",
            token: settings.token,
            client: "BugPacket",
            version: chrome.runtime.getManifest().version,
          })
        );
      };

      ws.onmessage = (event) => {
        let msg;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (msg.type === "hello-ok") {
          state = "connected";
          reconnectAttempt = 0;
          lastError = "";
          clearTimers();
          pingTimer = setInterval(() => {
            try {
              if (socket?.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ type: "ping", t: Date.now() }));
              }
            } catch {
              /* close handler will reconnect */
            }
          }, PING_INTERVAL_MS);
          settle(resolve, status());
        } else if (msg.type === "error" && msg.code === "unauthorized") {
          state = "error";
          lastError =
            "Bridge rejected the pairing token. Copy the current token " +
            "from the bridge terminal and try again.";
          manualDisconnect = true; // retrying a wrong token won't help
          settings.enabled = false;
          saveSettings(settings).catch(() => {});
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          settle(reject, new Error(lastError));
        } else if (msg.type === "evidence-ack") {
          const pending = pendingAcks.get(msg.id);
          if (pending) {
            pendingAcks.delete(msg.id);
            clearTimeout(pending.timer);
            lastSentAt = Date.now();
            pending.resolve(msg);
          }
        }
        // pong and anything else: ignore
      };

      ws.onerror = () => {
        // onclose follows with details; nothing useful here.
      };

      ws.onclose = (event) => {
        const wasConnected = state === "connected";
        if (socket === ws) socket = null;
        clearTimers();
        rejectPending(new Error("Bridge connection closed."));
        if (state !== "error") state = "disconnected";
        if (!settled) {
          if (state !== "error") {
            state = "error";
            lastError =
              event.code === 4401
                ? "Bridge rejected the pairing token."
                : `Could not reach the bridge at ws://127.0.0.1:${settings.port}. ` +
                  "Is bugpacket-mcp running?";
          }
          settle(reject, new Error(lastError));
        }
        if (wasConnected || settings.enabled) scheduleReconnect();
      };
    });
  }

  async function connectWithSettings(next) {
    await saveSettings({ ...next, enabled: true });
    manualDisconnect = false;
    reconnectAttempt = 0;
    if (socket && state === "connected") {
      // Port/token may have changed; restart cleanly.
      disconnectSocket();
    }
    return connect();
  }

  function disconnectSocket() {
    clearTimers();
    rejectPending(new Error("Bridge disconnected."));
    try {
      socket?.close();
    } catch {
      /* ignore */
    }
    socket = null;
    state = "disconnected";
  }

  async function disconnect() {
    manualDisconnect = true;
    await saveSettings({ ...settings, enabled: false });
    disconnectSocket();
    lastError = "";
    return status();
  }

  // Push one evidence package; resolves with the bridge ack.
  function sendEvidence(pkg) {
    if (state !== "connected" || !socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new Error("Agent bridge is not connected. Start bugpacket-mcp and connect first.")
      );
    }
    const id =
      Date.now().toString(36) +
      "-" +
      crypto.getRandomValues(new Uint32Array(1))[0].toString(36);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingAcks.delete(id);
        reject(new Error("Bridge did not acknowledge the evidence package."));
      }, ACK_TIMEOUT_MS);
      pendingAcks.set(id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ type: "evidence", id, package: pkg }));
      } catch (err) {
        pendingAcks.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  // Best-effort auto-push used after bundle export / Markdown copy:
  // never fails the user's main action.
  async function trySendEvidence(pkg) {
    if (state !== "connected") return { sent: false, reason: "not connected" };
    try {
      await sendEvidence(pkg);
      return { sent: true };
    } catch (err) {
      return { sent: false, reason: String(err?.message || err) };
    }
  }

  // Reconnect on service-worker startup if the user left it enabled.
  loadSettings()
    .then(() => {
      if (settings.enabled && settings.token) connect().catch(() => {});
    })
    .catch(() => {});

  globalThis.ACBridge = {
    DEFAULT_PORT,
    status,
    loadSettings,
    connectWithSettings,
    disconnect,
    sendEvidence,
    trySendEvidence,
  };
})();
