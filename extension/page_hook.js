// Vbee TTS Auto - page-context hook.
// Injected into the PAGE world (not the isolated content-script world) so it can
// see the site's own fetch/XHR and download triggers.
//
// Two jobs:
//   1. Capture the presigned S3 audio URL the "Tải xuống" button requests and
//      forward it to the content script via window.postMessage.
//   2. Suppress the browser's own download of that audio URL (anchor[download]
//      click, window.open, location assignment) so only the local server
//      downloads the file - no Chrome download dialog, no duplicate file.

(() => {
  if (window.__vbeeTtsPageHookLoaded) return;
  window.__vbeeTtsPageHookLoaded = true;

  const AUDIO_URL_RE = /amazonaws\.com\/synthesis\/.*\.mp3/i;
  const EDITOR_SELECTOR =
    ".public-DraftEditor-content[contenteditable=\"true\"][role=\"textbox\"]";

  // --- Draft.js state-based clear ------------------------------------------
  // Walk the React fiber from the editor to find the component props that
  // expose Draft.js onChange + editorState, then push an empty ContentState.
  // This is Draft.js's official way to set content, so it actually clears the
  // editor (synthetic DOM events only append) without crashing React.
  function findDraftProps() {
    const ed = document.querySelector(EDITOR_SELECTOR);
    if (!ed) return null;
    const root = ed.closest(".DraftEditor-root") || ed;
    const key = Object.keys(root).find(
      (k) =>
        k.startsWith("__reactFiber$") ||
        k.startsWith("__reactInternalInstance$")
    );
    if (!key) return null;
    let node = root[key];
    for (let i = 0; i < 40 && node; i++, node = node.return) {
      const p = node.memoizedProps || {};
      if (p.onChange && p.editorState) return p;
    }
    return null;
  }

  function clearDraftEditor() {
    const props = findDraftProps();
    if (!props) return { ok: false, error: "draft_props_not_found" };
    try {
      const es = props.editorState;
      const ES = es.constructor;
      const CS = es.getCurrentContent().constructor;
      if (typeof ES.push !== "function" || typeof CS.createFromText !== "function") {
        return { ok: false, error: "draft_api_unavailable" };
      }
      const emptyContent = CS.createFromText("");
      const emptyState = ES.push(es, emptyContent, "remove-range");
      props.onChange(emptyState);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: "draft_clear_failed:" + (e && e.message) };
    }
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.__vbeeTts !== true || d.type !== "clear_editor") return;
    const result = clearDraftEditor();
    window.postMessage(
      { __vbeeTts: true, type: "clear_editor_result", reqId: d.reqId, ...result },
      "*"
    );
  });

  function isAudioUrl(url) {
    return typeof url === "string" && AUDIO_URL_RE.test(url);
  }

  function report(url) {
    if (!isAudioUrl(url)) return;
    window.postMessage({ __vbeeTts: true, type: "audio_url", url }, "*");
  }

  // --- 1. Capture the URL from network calls -------------------------------

  // Hook fetch.
  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (...args) {
      try {
        const input = args[0];
        const url =
          typeof input === "string"
            ? input
            : input && input.url
            ? input.url
            : "";
        report(url);
      } catch (e) {}
      return origFetch.apply(this, args).then((resp) => {
        try {
          report(resp && resp.url);
        } catch (e) {}
        return resp;
      });
    };
  }

  // Hook XMLHttpRequest.
  const OrigXHR = window.XMLHttpRequest;
  if (OrigXHR) {
    const origOpen = OrigXHR.prototype.open;
    OrigXHR.prototype.open = function (method, url, ...rest) {
      try {
        report(url);
      } catch (e) {}
      this.addEventListener("load", () => {
        try {
          report(this.responseURL);
        } catch (e) {}
      });
      return origOpen.call(this, method, url, ...rest);
    };
  }

  // --- 2. Suppress the browser's own download of the audio URL -------------

  // a) Anchor click: if an <a> points at the audio URL (often with a download
  //    attribute), capture the URL and cancel the navigation/download.
  const origAnchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    try {
      if (isAudioUrl(this.href)) {
        report(this.href);
        // Swallow the click so Chrome does not download it.
        return;
      }
    } catch (e) {}
    return origAnchorClick.apply(this, arguments);
  };

  // b) Capture-phase click listener: catches anchors triggered by real user/
  //    synthetic clicks that bubble, before default download behaviour.
  document.addEventListener(
    "click",
    (ev) => {
      try {
        const a =
          ev.target &&
          ev.target.closest &&
          ev.target.closest("a[href]");
        if (a && isAudioUrl(a.href)) {
          report(a.href);
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
        }
      } catch (e) {}
    },
    true
  );

  // c) window.open with the audio URL.
  const origOpen = window.open;
  window.open = function (url, ...rest) {
    try {
      if (isAudioUrl(url)) {
        report(url);
        return null; // do not open / download
      }
    } catch (e) {}
    return origOpen.apply(this, [url, ...rest]);
  };

  // d) Programmatic <a download> created and clicked in one shot: many SPAs do
  //    document.createElement('a'); a.href=url; a.download=...; a.click().
  //    The HTMLAnchorElement.prototype.click hook (a) already covers .click(),
  //    but some code dispatches a MouseEvent instead. Guard dispatchEvent too.
  const origDispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function (evt) {
    try {
      if (
        this instanceof HTMLAnchorElement &&
        evt &&
        evt.type === "click" &&
        isAudioUrl(this.href)
      ) {
        report(this.href);
        return true; // pretend it dispatched; swallow the download
      }
    } catch (e) {}
    return origDispatch.call(this, evt);
  };
})();
