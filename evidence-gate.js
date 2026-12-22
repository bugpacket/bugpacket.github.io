// BugPacket — evidence gate (isolated world).
//
// Dynamically registered at document_start (all frames, scoped to the
// recording tab's origin) only while an evidence session is on. Its
// one job: ask the background worker whether THIS tab has an active
// evidence session. Only then does it activate the MAIN-world hook
// (evidence-hook.js) with the per-session nonce the worker issues.
// In any other tab the hook stays dormant, buffers nothing, and
// restores itself — recording never starts without the worker
// confirming the session for this exact tab.
//
// It also forwards the hook's content-free pings to the worker, which
// then probes the hook buffers via executeScript. Evidence entries
// themselves never travel through postMessage, so page scripts can
// neither read the evidence stream nor inject fake entries.
(() => {
  if (window.__bugpacketEvidenceGate) return;
  window.__bugpacketEvidenceGate = true;

  // Forward hook pings (no content, no identifiers). The worker only
  // probes tabs that actually have a session, so a spoofed ping from
  // page script causes at most a harmless extra probe.
  window.addEventListener("message", (event) => {
    try {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.__bugpacketEvidencePing !== true) return;
      chrome.runtime.sendMessage({ type: "ac:evidence-ping" }).catch(() => {});
    } catch {
      /* relay is best-effort */
    }
  });

  let activation = null;
  let retries = 0;

  function postActivation() {
    if (!activation) return;
    try {
      window.postMessage(
        {
          __bugpacketEvidenceActivate: true,
          nonce: activation.nonce,
          generation: activation.generation,
          enabledAt: activation.enabledAt,
        },
        window.location.origin
      );
    } catch {
      /* ignore */
    }
    // The MAIN-world hook may not be installed yet when the worker
    // answers (registration order isn't guaranteed), so repeat the
    // activation a few times. The hook ignores duplicates.
    retries += 1;
    if (retries < 3) setTimeout(postActivation, retries * 150);
  }

  try {
    chrome.runtime
      .sendMessage({ type: "ac:evidence-gate-query" })
      .then((res) => {
        if (res?.ok && res.active && typeof res.nonce === "string") {
          activation = res;
          postActivation();
        } else {
          // Not this tab's session: tell the dormant hook to discard
          // its quarantine and remove itself. Repeat briefly in case
          // the hook installs after us. A spoofed gate-no from page
          // script can only stop a not-yet-activated hook; the
          // worker's re-arm loop recovers the recording tab.
          let tries = 0;
          const postNo = () => {
            try {
              window.postMessage(
                { __bugpacketEvidenceGateNo: true },
                window.location.origin
              );
            } catch {
              /* ignore */
            }
            tries += 1;
            if (tries < 4) setTimeout(postNo, tries * 120);
          };
          postNo();
        }
      })
      .catch(() => {});
  } catch {
    /* worker unavailable; hook stays dormant and self-restores */
  }
})();
