"""One-off: verify local operator sign-in (dev token seam)."""

import base64
import json
import sys
import urllib.request

login = sys.argv[1] if len(sys.argv) > 1 else "demo.operator"
password = sys.argv[2] if len(sys.argv) > 2 else "CHANGE_ME_LOCAL_ONLY_OPERATOR_TOKEN"
basic = base64.b64encode(f"{login}:{password}".encode()).decode()
request = urllib.request.Request(
    "http://127.0.0.1:8000/api/v1/operator/auth/session",
    method="POST",
    headers={"Authorization": f"Basic {basic}"},
)
try:
    with urllib.request.urlopen(request, timeout=15) as response:
        body = json.loads(response.read())
        print("OK", response.status, body.get("display_name"), body.get("role"))
except urllib.error.HTTPError as exc:
    print("FAIL", exc.code, exc.read().decode()[:300])
