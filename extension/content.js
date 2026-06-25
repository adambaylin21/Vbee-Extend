// Vbee TTS Auto - content script
// Runs on https://studio.vbee.vn/* and performs the DOM automation:
//   1. fill text into the Draft.js editor
//   2. click "Tạo audio"
//   3. wait for the new request to finish
//   4. click its download button

(() => {
  if (window.__vbeeTtsContentLoaded) return;
  window.__vbeeTtsContentLoaded = true;

  const EDITOR_SELECTOR =
    '.public-DraftEditor-content[contenteditable="true"][role="textbox"]';

  function log(...args) {
    console.log("[vbee-content]", ...args);
  }

  // Inject the page-context hook so we can observe the site's own fetch/XHR and
  // capture the presigned S3 audio URL the download button requests.
  function injectPageHook() {
    if (document.getElementById("__vbee-tts-page-hook")) return;
    const el = document.createElement("script");
    el.id = "__vbee-tts-page-hook";
    el.src = chrome.runtime.getURL("page_hook.js");
    el.onload = () => el.remove();
    (document.head || document.documentElement).appendChild(el);
  }
  injectPageHook();

  // Most recent audio URL captured from the page (with a timestamp).
  let lastAudioUrl = null;
  let lastAudioUrlAt = 0;
  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.__vbeeTts !== true || d.type !== "audio_url") return;
    lastAudioUrl = d.url;
    lastAudioUrlAt = Date.now();
  });

  // Wait for an audio URL captured after `afterTs`.
  function waitForAudioUrl(afterTs, timeout = 15000) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const tick = () => {
        if (lastAudioUrl && lastAudioUrlAt >= afterTs) {
          resolve(lastAudioUrl);
          return;
        }
        if (Date.now() - start > timeout) {
          reject(new Error("audio_url_not_captured"));
          return;
        }
        setTimeout(tick, 150);
      };
      tick();
    });
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  // Wait for an element matching selector (optionally passing a predicate).
  function waitForElement(selector, { timeout = 30000, predicate = null } = {}) {
    return new Promise((resolve, reject) => {
      const check = () => {
        const els = document.querySelectorAll(selector);
        for (const el of els) {
          if (!predicate || predicate(el)) return el;
        }
        return null;
      };
      const found = check();
      if (found) return resolve(found);

      const obs = new MutationObserver(() => {
        const el = check();
        if (el) {
          obs.disconnect();
          clearTimeout(timer);
          resolve(el);
        }
      });
      obs.observe(document.body, { childList: true, subtree: true, attributes: true });

      const timer = setTimeout(() => {
        obs.disconnect();
        reject(new Error("wait_timeout:" + selector));
      }, timeout);
    });
  }

  // Place the caret/selection inside the editor (and select existing content)
  // without mutating the DOM that Draft.js/React manages.
  function selectEditorContents(editor) {
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // Fill text into a Draft.js editor by simulating a paste.
  //
  // Draft.js manages its own EditorState and reconciles the contenteditable DOM
  // against React's virtual DOM. Mutating the DOM directly (execCommand /
  // synthetic InputEvent / selectAllChildren) can desync the two and make React
  // throw and unmount (#root goes blank). A synthetic "paste" event is the safe
  // path: Draft.js has an onPaste handler that ingests clipboardData text
  // through its own state, so the DOM stays consistent.
  // Dispatch a synthetic paste event carrying the given text to the editor.
  // Draft.js ingests it through its onPaste handler, so an empty string clears
  // the current content the same safe way a real paste replaces it.
  function pasteText(editor, text) {
    const dt = new DataTransfer();
    dt.setData("text/plain", text);
    const pasteEvent = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    try {
      if (!pasteEvent.clipboardData) {
        Object.defineProperty(pasteEvent, "clipboardData", { value: dt });
      }
    } catch (e) {
      // ignore - constructor value will be used
    }
    editor.dispatchEvent(pasteEvent);
  }

  // Clear the editor via Draft.js state in the page context. Synthetic DOM
  // events (empty paste, deleteContentBackward) only append in this Draft.js
  // build, so we ask the page hook to push an empty ContentState through Draft's
  // own onChange - the official, reliable way to wipe content.
  function clearEditorViaPageHook(timeout = 3000) {
    return new Promise((resolve) => {
      const reqId = "clr_" + Date.now() + "_" + Math.random().toString(36).slice(2);
      let done = false;
      const onMsg = (ev) => {
        if (ev.source !== window) return;
        const d = ev.data;
        if (!d || d.__vbeeTts !== true || d.type !== "clear_editor_result") return;
        if (d.reqId !== reqId) return;
        done = true;
        window.removeEventListener("message", onMsg);
        resolve(d);
      };
      window.addEventListener("message", onMsg);
      window.postMessage({ __vbeeTts: true, type: "clear_editor", reqId }, "*");
      setTimeout(() => {
        if (done) return;
        window.removeEventListener("message", onMsg);
        resolve({ ok: false, error: "clear_timeout" });
      }, timeout);
    });
  }

  // Clear the editor before filling. Prefer the Draft.js state clear; if that
  // is unavailable, fall back to an empty paste (harmless no-op at worst).
  async function clearEditor(editor) {
    const res = await clearEditorViaPageHook();
    if (res && res.ok) {
      await sleep(80);
      return;
    }
    // Fallback path (older/changed Draft builds).
    selectEditorContents(editor);
    await sleep(50);
    pasteText(editor, "");
    await sleep(120);
  }

  async function fillEditor(text) {
    const editor = await waitForElement(EDITOR_SELECTOR, { timeout: 15000 });

    // Wipe any existing content first so old text cannot mix with the new.
    await clearEditor(editor);

    // Focus and select all current content so the paste replaces it.
    selectEditorContents(editor);
    await sleep(50);

    // Build a paste event carrying the text via DataTransfer.
    const dt = new DataTransfer();
    dt.setData("text/plain", text);
    const pasteEvent = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });

    // Some browsers ignore the clipboardData passed to the constructor; ensure
    // it is present on the dispatched event.
    try {
      if (!pasteEvent.clipboardData) {
        Object.defineProperty(pasteEvent, "clipboardData", { value: dt });
      }
    } catch (e) {
      // ignore - constructor value will be used
    }

    editor.dispatchEvent(pasteEvent);
    await sleep(200);

    // Verify the text landed; if not, surface a clear error instead of
    // proceeding to click a disabled button.
    const current = (editor.innerText || "").replace(/\s+/g, " ").trim();
    const wanted = text.replace(/\s+/g, " ").trim();
    if (wanted && !current.includes(wanted.slice(0, Math.min(20, wanted.length)))) {
      throw new Error("editor_fill_failed");
    }
    return true;
  }

  // Find the "Tạo audio" button. Robust against whitespace/case differences
  // and minor DOM/class changes.
  function findCreateButton() {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();

    // a) Original class-based match.
    for (const lbl of document.querySelectorAll("div.text-button-request")) {
      if (norm(lbl.textContent) === "tạo audio") {
        const btn = lbl.closest("button");
        if (btn) return btn;
      }
    }

    // b) Fallback: any button whose text contains "tạo audio".
    for (const btn of document.querySelectorAll("button")) {
      if (norm(btn.textContent).includes("tạo audio")) return btn;
    }

    return null;
  }

  // Snapshot existing request ids from the request list.
  function snapshotRequestIds() {
    const ids = new Set();
    document
      .querySelectorAll("span[data-id=\"download-req-audio\"][data-request-id]")
      .forEach((el) => ids.add(el.getAttribute("data-request-id")));
    // Also capture request ids from any element carrying data-request-id,
    // so we can detect a brand-new request even before its download span exists.
    document
      .querySelectorAll("[data-request-id]")
      .forEach((el) => ids.add(el.getAttribute("data-request-id")));
    return ids;
  }

  // Detect a request id that appeared after the snapshot.
  function findNewRequestId(beforeIds) {
    const all = document.querySelectorAll("[data-request-id]");
    for (const el of all) {
      const id = el.getAttribute("data-request-id");
      if (id && !beforeIds.has(id)) return id;
    }
    return null;
  }

  // Wait until a new request id appears (the one this job created).
  function waitForNewRequestId(beforeIds, timeout = 20000) {
    return new Promise((resolve, reject) => {
      const immediate = findNewRequestId(beforeIds);
      if (immediate) return resolve(immediate);

      const obs = new MutationObserver(() => {
        const id = findNewRequestId(beforeIds);
        if (id) {
          obs.disconnect();
          clearTimeout(timer);
          resolve(id);
        }
      });
      const root = document.getElementById("requests") || document.body;
      obs.observe(root, { childList: true, subtree: true, attributes: true });

      const timer = setTimeout(() => {
        obs.disconnect();
        reject(new Error("new_request_timeout"));
      }, timeout);
    });
  }

  // Wait until the download button for a specific request id is available/enabled.
  async function waitForDownloadButton(requestId, timeoutSec) {
    const selector =
      'span[data-id="download-req-audio"][data-request-id="' +
      requestId +
      '"] button';
    const el = await waitForElement(selector, {
      timeout: timeoutSec * 1000,
      predicate: (btn) => !btn.disabled,
    });
    return el;
  }

  async function runJob(payload) {
    const { jobId, text, timeoutSec } = payload;

    const sendProgress = (stage) =>
      chrome.runtime.sendMessage({ type: "vbee_tts_progress", jobId, stage });

    // 1. Fill text.
    await fillEditor(text);
    sendProgress("text_filled");

    // 2. Snapshot then click "Tạo audio".
    const beforeIds = snapshotRequestIds();
    const createBtn = findCreateButton();
    if (!createBtn) throw new Error("create_button_not_found");
    createBtn.click();
    sendProgress("create_clicked");

    // 3. Identify the new request and wait for it to finish.
    const newId = await waitForNewRequestId(beforeIds, 20000);
    sendProgress("request_created");

    const dlBtn = await waitForDownloadButton(newId, timeoutSec);
    sendProgress("generation_done");

    // 4. Click download to trigger the request, then capture the presigned S3
    //    audio URL from the page hook and hand it to the server to download
    //    directly. This avoids Chrome's download dialog hanging the job.
    const clickedAt = Date.now();
    sendProgress("download_clicked");
    await sleep(100);
    dlBtn.click();

    const audioUrl = await waitForAudioUrl(clickedAt, 15000);

    chrome.runtime.sendMessage({
      type: "vbee_tts_done",
      jobId,
      requestId: newId,
      audioUrl,
    });
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== "vbee_tts_run") return;
    runJob(msg)
      .then(() => sendResponse && sendResponse({ ok: true }))
      .catch((err) => {
        chrome.runtime.sendMessage({
          type: "vbee_tts_error",
          jobId: msg.jobId,
          error: (err && err.message) || "unknown_error",
        });
        sendResponse && sendResponse({ ok: false });
      });
    return true; // async response
  });

  log("content script ready");
})();
