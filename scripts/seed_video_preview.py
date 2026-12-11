"""One-off: push a local mp4 into a fresh dialog through the Tag ingress."""

import base64
import json
import urllib.request

path = "/mnt/e/users/kvasha_sn/Downloads/20261026-0831-03.6908449.mp4"
body = {
    "team_id": "team-local",
    "team_domain": "local",
    "channel_id": "dm-video-preview",
    "user_id": "local-video-user",
    "user_name": "video.tester",
    "user_display_name": "Тест Видео",
    "post_id": "post-video-preview-1",
    "text": "Не открывается отчёт, вот запись экрана",
    "files": [
        {
            "file_name": "screen-record.mp4",
            "mime_type": "video/mp4",
            "content_b64": base64.b64encode(open(path, "rb").read()).decode(),
        }
    ],
}
request = urllib.request.Request(
    "http://127.0.0.1:8000/api/v1/integrations/tag/messages",
    data=json.dumps(body).encode(),
    headers={
        "Authorization": "Bearer CHANGE_ME_LOCAL_ONLY_BOT_TOKEN",
        "Content-Type": "application/json",
    },
)
with urllib.request.urlopen(request, timeout=120) as response:
    print(response.status, response.read().decode()[:1000])
