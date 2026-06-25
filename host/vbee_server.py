#!/usr/bin/env python3
"""Vbee TTS local server (WebSocket transport).

Runs two roles in one process:
  - HTTP server (127.0.0.1:8765) exposing the REST API:
      POST /tts, GET /tts/{job_id}, GET /health
  - WebSocket server (ws://127.0.0.1:8765/ws) that the extension connects to.

The extension connects OUT to this server; jobs created via POST /tts are sent
to the connected extension. If no extension is connected yet, jobs are queued
and flushed when the extension (re)connects.

No third-party dependencies; stdlib only. WebSocket (RFC 6455) framing is
implemented inline. HTTP and WS share the same port via a manual upgrade check.
"""
import os
import re
import sys
import json
import struct
import hashlib
import base64
import threading
import socket
import uuid
import time
import urllib.parse
import urllib.request
from collections import deque

HOST = "127.0.0.1"
PORT = 8765
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

# Where downloaded audio files are saved. Override with VBEE_DOWNLOAD_DIR.
DOWNLOAD_DIR = os.environ.get(
    "VBEE_DOWNLOAD_DIR",
    os.path.join(os.path.expanduser("~"), "Downloads"),
)

# Shared state ---------------------------------------------------------------
_lock = threading.Lock()
# job_id -> {status, file_path, file_name, error, created_at}
_jobs = {}
# Jobs waiting to be delivered to the extension (when none connected yet).
_pending_outbound = deque()
# The single active extension websocket connection (most recent wins).
_ext_conn = {"sock": None, "lock": threading.Lock()}


def _log(*args):
    print("[vbee-server]", *args, file=sys.stderr, flush=True)


def _extension_connected():
    return _ext_conn["sock"] is not None


# WebSocket framing (server -> client, no mask; client -> server, masked) -----
def _ws_send(sock, payload_str):
    data = payload_str.encode("utf-8")
    header = bytearray()
    header.append(0x81)  # FIN + text frame
    length = len(data)
    if length < 126:
        header.append(length)
    elif length < 65536:
        header.append(126)
        header += struct.pack(">H", length)
    else:
        header.append(127)
        header += struct.pack(">Q", length)
    sock.sendall(bytes(header) + data)


def _recv_exact(sock, n):
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


def _ws_recv(sock):
    """Read one text/close/ping frame from a client. Returns (opcode, text) or None."""
    first2 = _recv_exact(sock, 2)
    if not first2:
        return None
    b0, b1 = first2[0], first2[1]
    opcode = b0 & 0x0F
    masked = (b1 & 0x80) != 0
    length = b1 & 0x7F
    if length == 126:
        ext = _recv_exact(sock, 2)
        if ext is None:
            return None
        length = struct.unpack(">H", ext)[0]
    elif length == 127:
        ext = _recv_exact(sock, 8)
        if ext is None:
            return None
        length = struct.unpack(">Q", ext)[0]
    mask = b""
    if masked:
        mask = _recv_exact(sock, 4)
        if mask is None:
            return None
    payload = _recv_exact(sock, length) if length else b""
    if payload is None:
        return None
    if masked and payload:
        payload = bytes(payload[i] ^ mask[i % 4] for i in range(len(payload)))
    if opcode == 0x8:  # close
        return ("close", None)
    if opcode == 0x9:  # ping -> caller should pong
        return ("ping", payload)
    if opcode == 0xA:  # pong
        return ("pong", None)
    try:
        return ("text", payload.decode("utf-8"))
    except UnicodeDecodeError:
        return ("text", "")


def _ws_send_pong(sock, payload=b""):
    header = bytearray([0x8A, len(payload) & 0x7F])
    sock.sendall(bytes(header) + payload)


# Outbound delivery to extension --------------------------------------------
def _send_to_extension(obj):
    """Send a job/control frame to the connected extension, or queue it."""
    with _ext_conn["lock"]:
        sock = _ext_conn["sock"]
        if sock is None:
            if obj.get("action") == "tts":
                _pending_outbound.append(obj)
            return False
        try:
            _ws_send(sock, json.dumps(obj, ensure_ascii=False))
            return True
        except OSError:
            _ext_conn["sock"] = None
            if obj.get("action") == "tts":
                _pending_outbound.append(obj)
            return False


def _flush_pending():
    with _ext_conn["lock"]:
        sock = _ext_conn["sock"]
        if sock is None:
            return
        while _pending_outbound:
            obj = _pending_outbound[0]
            try:
                _ws_send(sock, json.dumps(obj, ensure_ascii=False))
                _pending_outbound.popleft()
            except OSError:
                _ext_conn["sock"] = None
                return


def _filename_from_url(url):
    """Derive a safe filename from the audio URL path."""
    path = urllib.parse.urlparse(url).path
    name = os.path.basename(urllib.parse.unquote(path)) or "vbee_audio.mp3"
    # Strip anything unsafe; keep it simple.
    name = re.sub(r"[^\w.\-]+", "_", name)
    if not name.lower().endswith((".mp3", ".wav", ".m4a", ".ogg")):
        name += ".mp3"
    return name


def _download_audio(url):
    """Fetch the presigned audio URL and save it. Returns (path, name).

    The presigned link expires quickly (~3 min), so this must run promptly.
    """
    os.makedirs(DOWNLOAD_DIR, exist_ok=True)
    name = _filename_from_url(url)
    dest = os.path.join(DOWNLOAD_DIR, name)
    # Avoid clobbering an existing file.
    if os.path.exists(dest):
        base, ext = os.path.splitext(name)
        dest = os.path.join(DOWNLOAD_DIR, "%s_%s%s" % (base, uuid.uuid4().hex[:8], ext))
    req = urllib.request.Request(url, headers={"User-Agent": "vbee-tts-auto/1.0"})
    with urllib.request.urlopen(req, timeout=60) as resp, open(dest, "wb") as f:
        while True:
            chunk = resp.read(65536)
            if not chunk:
                break
            f.write(chunk)
    return dest, os.path.basename(dest)


def _handle_audio_url(job_id, url):
    """Download the audio in a worker thread and record the result on the job."""
    try:
        path, name = _download_audio(url)
        with _lock:
            job = _jobs.get(job_id)
            if job is not None:
                job["status"] = "done"
                job["file_path"] = path
                job["file_name"] = name
        _log("downloaded", job_id, path)
    except Exception as e:  # noqa: BLE001 - report any download failure
        with _lock:
            job = _jobs.get(job_id)
            if job is not None:
                job["status"] = "error"
                job["error"] = "download_failed: %s" % e
        _log("download failed", job_id, e)


def _apply_job_update(msg):
    job_id = msg.get("job_id")
    if not job_id:
        return
    audio_url = msg.get("audio_url")
    with _lock:
        job = _jobs.get(job_id)
        if job is None:
            return
        if msg.get("error"):
            job["status"] = "error"
            job["error"] = msg["error"]
        elif msg.get("status") and not audio_url:
            # Keep "processing" until the file is actually downloaded; don't let
            # a "done" status arrive before the file exists.
            if msg["status"] != "done":
                job["status"] = msg["status"]
        if msg.get("file_path"):
            job["file_path"] = msg["file_path"]
        if msg.get("file_name"):
            job["file_name"] = msg["file_name"]
    _log("job update", job_id, msg.get("status"), msg.get("error"))
    # If an audio URL arrived, download it now (off the WS reader thread) since
    # the presigned link expires within minutes.
    if audio_url:
        threading.Thread(
            target=_handle_audio_url, args=(job_id, audio_url), daemon=True
        ).start()


def dispatch_tts(text, title, timeout_sec):
    job_id = uuid.uuid4().hex
    with _lock:
        _jobs[job_id] = {
            "status": "processing",
            "file_path": None,
            "file_name": None,
            "error": None,
            "created_at": time.time(),
        }
    _send_to_extension(
        {
            "action": "tts",
            "job_id": job_id,
            "text": text,
            "title": title,
            "timeout_sec": timeout_sec,
        }
    )
    return job_id


# Connection handling --------------------------------------------------------
def _read_http_request(sock):
    """Read an HTTP request head + body. Returns (method, path, headers, body) or None."""
    sock.settimeout(30)
    data = b""
    while b"\r\n\r\n" not in data:
        chunk = sock.recv(4096)
        if not chunk:
            return None
        data += chunk
        if len(data) > 1_000_000:
            return None
    head, _, rest = data.partition(b"\r\n\r\n")
    lines = head.decode("latin-1").split("\r\n")
    request_line = lines[0].split(" ")
    if len(request_line) < 2:
        return None
    method, path = request_line[0], request_line[1]
    headers = {}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    body = rest
    try:
        clen = int(headers.get("content-length", "0"))
    except ValueError:
        clen = 0
    while len(body) < clen:
        chunk = sock.recv(min(4096, clen - len(body)))
        if not chunk:
            break
        body += chunk
    return method, path, headers, body


def _send_http_json(sock, code, obj):
    body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    reason = {
        200: "OK",
        202: "Accepted",
        400: "Bad Request",
        404: "Not Found",
        503: "Service Unavailable",
    }.get(code, "OK")
    head = (
        "HTTP/1.1 %d %s\r\n"
        "Content-Type: application/json; charset=utf-8\r\n"
        "Content-Length: %d\r\n"
        "Connection: close\r\n"
        "\r\n" % (code, reason, len(body))
    ).encode("latin-1")
    sock.sendall(head + body)


def _handle_http(sock, method, path, headers, body):
    if method == "GET" and path == "/health":
        _send_http_json(sock, 200, {
            "status": "ok",
            "extension_connected": _extension_connected(),
        })
        return
    if method == "GET" and path.startswith("/tts/"):
        job_id = path[len("/tts/"):].strip("/")
        with _lock:
            job = _jobs.get(job_id)
            if job is None:
                _send_http_json(sock, 404, {"error": "job_not_found"})
                return
            _send_http_json(sock, 200, {
                "job_id": job_id,
                "status": job["status"],
                "file_path": job["file_path"],
                "file_name": job["file_name"],
                "error": job["error"],
            })
        return
    if method == "POST" and path == "/tts":
        try:
            payload = json.loads(body.decode("utf-8")) if body else {}
        except (json.JSONDecodeError, UnicodeDecodeError):
            _send_http_json(sock, 400, {"error": "invalid_json"})
            return
        text = (payload.get("text") or "").strip()
        if not text:
            _send_http_json(sock, 400, {"error": "empty_text"})
            return
        title = payload.get("title") or ""
        try:
            timeout_sec = int(payload.get("timeout_sec") or 300)
        except (TypeError, ValueError):
            timeout_sec = 300
        if not _extension_connected():
            _send_http_json(sock, 503, {"error": "extension_not_connected"})
            return
        job_id = dispatch_tts(text, title, timeout_sec)
        _send_http_json(sock, 202, {"job_id": job_id, "status": "processing"})
        return
    _send_http_json(sock, 404, {"error": "not_found"})


def _handle_ws(sock, headers):
    key = headers.get("sec-websocket-key")
    if not key:
        sock.close()
        return
    accept = base64.b64encode(
        hashlib.sha1((key + WS_GUID).encode("latin-1")).digest()
    ).decode("latin-1")
    handshake = (
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        "Sec-WebSocket-Accept: %s\r\n"
        "\r\n" % accept
    ).encode("latin-1")
    sock.sendall(handshake)
    sock.settimeout(None)

    # Register as the active extension connection.
    with _ext_conn["lock"]:
        old = _ext_conn["sock"]
        _ext_conn["sock"] = sock
    if old is not None:
        try:
            old.close()
        except OSError:
            pass
    _log("extension connected via ws")
    try:
        _ws_send(sock, json.dumps({"type": "welcome"}))
    except OSError:
        pass
    _flush_pending()

    try:
        while True:
            frame = _ws_recv(sock)
            if frame is None:
                break
            opcode, payload = frame
            if opcode == "close":
                break
            if opcode == "ping":
                _ws_send_pong(sock, payload or b"")
                continue
            if opcode == "pong":
                continue
            if opcode == "text":
                try:
                    msg = json.loads(payload)
                except json.JSONDecodeError:
                    continue
                mtype = msg.get("type")
                if mtype == "ping":
                    _send_to_extension({"type": "pong"})
                    continue
                if mtype == "hello":
                    _flush_pending()
                    continue
                # Otherwise it's a job status update.
                _apply_job_update(msg)
    finally:
        with _ext_conn["lock"]:
            if _ext_conn["sock"] is sock:
                _ext_conn["sock"] = None
        try:
            sock.close()
        except OSError:
            pass
        _log("extension ws disconnected")


def _handle_conn(sock):
    try:
        parsed = _read_http_request(sock)
        if parsed is None:
            sock.close()
            return
        method, path, headers, body = parsed
        upgrade = headers.get("upgrade", "").lower()
        if upgrade == "websocket" and (path == "/ws" or path.startswith("/ws")):
            _handle_ws(sock, headers)
        else:
            _handle_http(sock, method, path, headers, body)
            sock.close()
    except OSError:
        try:
            sock.close()
        except OSError:
            pass


def main():
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((HOST, PORT))
    srv.listen(16)
    _log("listening on http+ws://%s:%d  (ws path: /ws)" % (HOST, PORT))
    try:
        while True:
            conn, _addr = srv.accept()
            threading.Thread(target=_handle_conn, args=(conn,), daemon=True).start()
    except KeyboardInterrupt:
        _log("shutting down")
    finally:
        srv.close()


if __name__ == "__main__":
    main()
