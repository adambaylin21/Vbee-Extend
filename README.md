# Vbee TTS Auto

Tự động điền text, bấm **Tạo audio**, chờ hoàn tất, bắt link audio rồi **tự tải
file về** trên `studio.vbee.vn` — điều khiển qua một HTTP API local để gọi từ
chương trình khác.

## Kiến trúc

```
Chương trình của bạn → HTTP (127.0.0.1:8765) → server local (Python)
                                                      ↕ WebSocket (/ws)
                                          Extension service worker
                                                      ↓
                                          content script + page hook (DOM Vbee)
```

Server local đóng 2 vai trò trong một process:
- **HTTP endpoint** (`/tts`, `/tts/{job_id}`, `/health`) để chương trình ngoài gọi vào.
- **WebSocket server** (`/ws`) — extension tự kết nối ra để nhận job và gửi kết quả về.

Luồng một job:
1. `POST /tts` → server đẩy lệnh sang extension qua WebSocket.
2. Content script **xóa sạch editor** (qua Draft.js state), điền text mới, bấm **Tạo audio**.
3. Chờ đúng request vừa tạo hoàn tất, bấm **Tải xuống**.
4. Page hook bắt URL presigned S3 **và chặn** download của Chrome (không hộp thoại, không file trùng).
5. Server nhận URL, tự tải file về ngay (link hết hạn ~3 phút), rồi báo `done` kèm đường dẫn.

## Cài đặt

1. **Load extension**: mở `chrome://extensions`, bật *Developer mode*,
   *Load unpacked* → chọn thư mục `extension/`.
2. **Đăng nhập sẵn** `studio.vbee.vn/studio/text-to-speech` trong một tab.
3. **Chạy server**:
   ```bash
   python3 host/vbee_server.py
   ```
   Server lắng nghe `127.0.0.1:8765`. Extension tự kết nối tới `ws://127.0.0.1:8765/ws`
   và tự reconnect nếu server khởi động lại.

   Muốn lưu file vào thư mục khác (mặc định `~/Downloads`):
   ```bash
   VBEE_DOWNLOAD_DIR=/đường/dẫn/bạn/muốn python3 host/vbee_server.py
   ```

Không cần native host, không cần restart Chrome.

## Kiểm tra kết nối

```bash
curl -s http://127.0.0.1:8765/health
# -> {"status":"ok","extension_connected":true}
```

Nếu `extension_connected` là `false`: đảm bảo extension đã load và server đang chạy.
Service worker MV3 có thể đang ngủ — mở `chrome://extensions` →
*Inspect views: service worker* để đánh thức, rồi kiểm tra lại.

## HTTP API

| Method | Path           | Body / Param                      | Trả về |
|--------|----------------|-----------------------------------|--------|
| POST   | `/tts`         | `{text, title?, timeout_sec?}`    | `202 {job_id, status:"processing"}` |
| GET    | `/tts/{job_id}`| —                                 | `{job_id, status, file_path, file_name, error}` |
| GET    | `/health`      | —                                 | `{status, extension_connected}` |

`status` ∈ `processing | done | error`. Server **chỉ báo `done` sau khi file đã
tải xong**, nên khi thấy `done` thì `file_path` chắc chắn đã tồn tại trên đĩa.

## Cách đấu nối từ chương trình của bạn

Quy trình chuẩn: `POST /tts` lấy `job_id`, rồi poll `GET /tts/{job_id}` đến khi
`status` là `done` hoặc `error`.

```bash
# 1. Tạo job
curl -s -XPOST http://127.0.0.1:8765/tts \
  -H 'Content-Type: application/json' \
  -d '{"text":"Xin chào thế giới"}'
# -> {"job_id":"abc123...","status":"processing"}

# 2. Poll trạng thái
curl -s http://127.0.0.1:8765/tts/abc123...
# -> {"job_id":"abc123...","status":"done","file_path":"/Users/you/Downloads/...mp3",...}
```

Client mẫu Python (poll sẵn, in ra đường dẫn file):

```bash
python3 host/client_example.py "Văn bản cần đọc"
```

Ví dụ tích hợp tối giản (Python stdlib):

```python
import json, time, urllib.request

BASE = "http://127.0.0.1:8765"

def tts(text, timeout_sec=300, poll=2.0, max_wait=600):
    req = urllib.request.Request(
        BASE + "/tts",
        data=json.dumps({"text": text, "timeout_sec": timeout_sec}).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    job_id = json.loads(urllib.request.urlopen(req).read())["job_id"]
    deadline = time.time() + max_wait
    while time.time() < deadline:
        st = json.loads(urllib.request.urlopen(BASE + "/tts/" + job_id).read())
        if st["status"] == "done":
            return st["file_path"]
        if st["status"] == "error":
            raise RuntimeError(st["error"])
        time.sleep(poll)
    raise TimeoutError("job timed out")

print(tts("Văn bản cần đọc"))
```

## Mã lỗi thường gặp

| error | Ý nghĩa |
|-------|---------|
| `extension_not_connected` | Extension chưa kết nối WS (chưa load, hoặc service worker đang ngủ) |
| `no_vbee_tab` | Không tìm thấy tab studio.vbee.vn đang mở |
| `empty_text` | Thiếu trường `text` |
| `editor_fill_failed` | Không điền được text vào editor (DOM Vbee thay đổi) |
| `create_button_not_found` | Không tìm thấy nút "Tạo audio" |
| `generation_timeout` | Audio không tạo xong trong `timeout_sec` |
| `audio_url_not_captured` | Không bắt được link audio sau khi bấm tải |
| `download_failed: ...` | Server tải file thất bại (vd link hết hạn) |

## Ghi chú

- Selector dựa trên cấu trúc trang hiện tại; nếu Vbee đổi giao diện, cập nhật
  `extension/content.js` (`EDITOR_SELECTOR`, nhãn `Tạo audio`,
  `data-id="download-req-audio"`) và regex link audio trong `extension/page_hook.js`.
- Editor được xóa sạch qua Draft.js state (`onChange` + `ContentState` rỗng)
  trước mỗi lần điền, nên text mới không trộn với text cũ.
- Giả định đã đăng nhập sẵn; extension không tự đăng nhập.
- Server chỉ bind `127.0.0.1`, không expose ra mạng ngoài.
- Job gửi tới lúc extension chưa kết nối sẽ được queue và flush khi WS connect lại.
