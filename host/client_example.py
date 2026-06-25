#!/usr/bin/env python3
"""Example client for the Vbee TTS Auto local API.

Requires nothing beyond the Python stdlib. Start the flow with POST /tts,
then poll GET /tts/{job_id} until status is 'done' or 'error'.
"""
import json
import time
import urllib.request
import urllib.error

BASE = "http://127.0.0.1:8765"


def _request(method, path, body=None):
    url = BASE + path
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8"))


def health():
    return _request("GET", "/health")


def create_tts(text, title="", timeout_sec=300):
    return _request(
        "POST", "/tts", {"text": text, "title": title, "timeout_sec": timeout_sec}
    )


def get_status(job_id):
    return _request("GET", "/tts/" + job_id)


def run(text, poll_interval=2.0, max_wait=600):
    code, h = health()
    print("health:", h)
    if not h.get("extension_connected"):
        raise SystemExit("Extension not connected. Open Chrome with the extension + a logged-in Vbee tab.")

    code, res = create_tts(text)
    if code != 202:
        raise SystemExit("create failed: %s" % res)
    job_id = res["job_id"]
    print("job_id:", job_id)

    deadline = time.time() + max_wait
    while time.time() < deadline:
        code, status = get_status(job_id)
        print("status:", status.get("status"), status.get("file_name") or "")
        if status.get("status") == "done":
            print("DONE ->", status.get("file_path"))
            return status
        if status.get("status") == "error":
            print("ERROR ->", status.get("error"))
            return status
        time.sleep(poll_interval)
    raise SystemExit("timed out waiting for job")


if __name__ == "__main__":
    import sys
    text = sys.argv[1] if len(sys.argv) > 1 else "Xin chào, đây là bản thử nghiệm chuyển văn bản thành giọng nói."
    run(text)
