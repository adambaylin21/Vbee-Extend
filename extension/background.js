// Vbee TTS Auto - background service worker (MV3)
// Connects to a local WebSocket server and bridges jobs to the content script.
//
// Transport: WebSocket only -> ws://127.0.0.1:8765/ws
// Start the server first:  python3 host/vbee_server.py

const WS_URL = "ws://127.0.0.1:8765/ws";
const VBEE_URL_MATCH = "https://studio.vbee.vn/studio/text-to-speech";
const KEEPALIVE_ALARM = "vbee-ws-keepalive";

let ws = null; // websocket
let wsReconnectTimer = null;

// jobId -> { tabId, downloadId, fileName, filePath, downloadDone, timeoutHandle }
const activeJobs = new Map();
// Track downloads we are waiting to attribute to a job.
let pendingDownloadJob = null;

function log(...args) {
  console.log("[vbee-bg]", ...args);
}

// --- WebSocket transport ---------------------------------------------------

function sendToHost(msg) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    log("ws not open, cannot send", msg);
    return;
  }
  try {
    ws.send(JSON.stringify(msg));
  } catch (e) {
    log("ws send failed", e);
  }
}

function connectWs() {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  try {
    ws = new WebSocket(WS_URL);
  } catch (e) {
    log("WebSocket ctor threw", e);
    ws = null;
    scheduleWsReconnect();
    return;
  }
  ws.addEventListener("open", () => {
    log("ws connected");
    // Announce ourselves so the server flushes any queued jobs.
    sendToHost({ type: "hello", role: "extension" });
  });
  ws.addEventListener("message", (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch (e) {
      log("ws bad json", e);
      return;
    }
    handleHostMessage(msg);
  });
  ws.addEventListener("close", () => {
    log("ws closed");
    ws = null;
    scheduleWsReconnect();
  });
  ws.addEventListener("error", (e) => {
    log("ws error", e && e.message);
    // close handler will schedule reconnect
  });
}

function scheduleWsReconnect() {
  if (wsReconnectTimer) return;
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    connectWs();
  }, 1500);
}

function startTransport() {
  log("starting transport: ws");
  ensureKeepAlive();
  connectWs();
}

// MV3 service workers idle out after ~30s; a WebSocket alone does not keep it
// alive. Use chrome.alarms (~25s) to wake the worker and keep the WS connected.
function ensureKeepAlive() {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  if (!ws || ws.readyState === WebSocket.CLOSED) {
    connectWs();
  } else if (ws.readyState === WebSocket.OPEN) {
    // Lightweight ping to keep the worker and connection warm.
    sendToHost({ type: "ping" });
  }
});

// --- Job handling ----------------------------------------------------------

async function findVbeeTab() {
  const tabs = await chrome.tabs.query({ url: "https://studio.vbee.vn/*" });
  if (!tabs.length) return null;
  const tts = tabs.find((t) => t.url && t.url.includes("/studio/text-to-speech"));
  return tts || tabs[0];
}

function finishJob(jobId, result) {
  const job = activeJobs.get(jobId);
  if (!job) return;
  if (job.timeoutHandle) clearTimeout(job.timeoutHandle);
  activeJobs.delete(jobId);
  if (pendingDownloadJob === jobId) pendingDownloadJob = null;
  sendToHost({ job_id: jobId, ...result });
}

async function handleHostMessage(msg) {
  if (!msg) return;
  // Ignore transport control frames.
  if (msg.type === "pong" || msg.type === "welcome") return;
  log("from host", msg);
  if (msg.action !== "tts") return;

  const jobId = msg.job_id;
  const text = msg.text || "";
  const title = msg.title || "";
  const timeoutSec = Number(msg.timeout_sec) > 0 ? Number(msg.timeout_sec) : 300;

  if (!text) {
    sendToHost({ job_id: jobId, status: "error", error: "empty_text" });
    return;
  }

  const tab = await findVbeeTab();
  if (!tab) {
    sendToHost({ job_id: jobId, status: "error", error: "no_vbee_tab" });
    return;
  }

  activeJobs.set(jobId, {
    tabId: tab.id,
    downloadDone: false,
    fileName: null,
    filePath: null,
    timeoutHandle: setTimeout(() => {
      finishJob(jobId, { status: "error", error: "generation_timeout" });
    }, (timeoutSec + 30) * 1000),
  });

  try {
    await chrome.tabs.sendMessage(tab.id, {
      type: "vbee_tts_run",
      jobId,
      text,
      title,
      timeoutSec,
    });
  } catch (e) {
    finishJob(jobId, { status: "error", error: "content_script_unreachable" });
  }
}

// Messages from content script.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;
  const jobId = msg.jobId;

  if (msg.type === "vbee_tts_progress") {
    log("progress", jobId, msg.stage);
    if (msg.stage === "download_clicked") {
      pendingDownloadJob = jobId;
    }
    sendResponse && sendResponse({ ok: true });
    return;
  }

  if (msg.type === "vbee_tts_error") {
    finishJob(jobId, { status: "error", error: msg.error || "content_error" });
    sendResponse && sendResponse({ ok: true });
    return;
  }

  if (msg.type === "vbee_tts_done") {
    const job = activeJobs.get(jobId);
    if (!job) {
      sendResponse && sendResponse({ ok: true });
      return;
    }
    // The content script captured the presigned S3 audio URL. Hand it to the
    // server, which downloads the file directly (the link expires in ~3 min,
    // so the server must fetch it immediately). This avoids relying on Chrome's
    // download flow, which can prompt a dialog and hang the job.
    if (msg.audioUrl) {
      finishJob(jobId, { status: "done", audio_url: msg.audioUrl });
    } else {
      finishJob(jobId, { status: "error", error: "audio_url_not_captured" });
    }
    sendResponse && sendResponse({ ok: true });
    return;
  }
});

chrome.runtime.onStartup.addListener(startTransport);
chrome.runtime.onInstalled.addListener(startTransport);
startTransport();
