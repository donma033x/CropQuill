#!/usr/bin/env python3
"""Contract tests and CPU smoke test for the advanced OCR service.

Spawns real uvicorn instances bound to 127.0.0.1 (loopback only) with the
bundled PP-OCRv5 *mobile* models as a stand-in; deployments may swap in the
PP-OCRv5 server models. GPU execution is NOT tested here (no GPU in the test
environment).

Usage:  venv/bin/python tests/run_tests.py [kit-root]
kit-root defaults to the parent of the server/ directory.
"""
from __future__ import annotations

import io
import os
import subprocess
import sys
import time
from pathlib import Path

import requests
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
KIT = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else HERE.parent.parent
MODEL = KIT / "app" / "vendor" / "model"
FIXTURE = KIT / "checks" / "fixture.png"
PY = sys.executable

BASE_ENV = {
    "OCR_DET_MODEL": str(MODEL / "det.onnx"),
    "OCR_REC_MODEL": str(MODEL / "rec.onnx"),
    "OCR_DICTIONARY": str(MODEL / "dictionary.json"),
    "OCR_MODEL_LABEL": "PP-OCRv5 mobile (contract-test stand-in)",
    "OCR_DISCLOSURE_VERSION": "1",
}

failures = []


def check(name, condition, detail=""):
    mark = "PASS" if condition else "FAIL"
    print(f"[{mark}] {name}" + (f" — {detail}" if detail and not condition else ""))
    if not condition:
        failures.append(name)


def spawn(port, extra_env):
    env = dict(os.environ, **BASE_ENV, **extra_env,
               OCR_HOST="127.0.0.1", OCR_PORT=str(port), PYTHONPATH=str(HERE.parent))
    proc = subprocess.Popen(
        [PY, "-m", "uvicorn", "ocr_server.app:create_app", "--factory",
         "--host", "127.0.0.1", "--port", str(port), "--log-level", "warning"],
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    url = f"http://127.0.0.1:{port}"
    for _ in range(100):
        try:
            if requests.get(url + "/v1/health", timeout=1).status_code == 200:
                return proc, url
        except requests.RequestException:
            time.sleep(0.1)
    proc.kill()
    raise SystemExit(f"server on {port} did not come up")


def composite_with_decoy():
    """fixture card plus a decoy line outside it; returns (full, card_crop) PNG bytes."""
    card = Image.open(FIXTURE).convert("RGB")
    canvas = Image.new("RGB", (card.width + 40, card.height + 160), "white")
    canvas.paste(card, (20, 20))
    draw = ImageDraw.Draw(canvas)
    try:
        font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 44)
    except OSError:
        font = ImageFont.load_default(44)
    draw.text((30, card.height + 70), "DO NOT COPY 67890", fill="black", font=font)
    crop = canvas.crop((20, 20, 20 + card.width, 20 + card.height))
    def png(img):
        buf = io.BytesIO()
        img.save(buf, "PNG")
        return buf.getvalue()
    return png(canvas), png(crop)


def main():
    for needed in (MODEL / "det.onnx", MODEL / "rec.onnx", MODEL / "dictionary.json", FIXTURE):
        if not needed.is_file():
            raise SystemExit(f"missing {needed} — merge the models ZIP into the kit first")

    print("== contract tests: plain instance (no auth, one allowed origin) ==")
    proc, url = spawn(9123, {"OCR_ALLOWED_ORIGINS": "https://ocr.intranet.example"})
    try:
        r = requests.get(url + "/v1/info")
        check("GET /v1/info 200 + api v1", r.status_code == 200 and r.json().get("api") == "v1")
        info = r.json()
        check("info reports limits + disclosure_version",
              info.get("limits", {}).get("max_bytes") == 8 * 1024 * 1024
              and info.get("disclosure_version") == "1")
        check("info reports retention policy", "in-memory" in info.get("retention", ""))
        check("info has no ACAO without Origin", "access-control-allow-origin" not in r.headers)

        fixture = FIXTURE.read_bytes()
        r = requests.post(url + "/v1/ocr", data=fixture,
                          headers={"Content-Type": "image/png"})
        check("POST /v1/ocr 200", r.status_code == 200, r.text[:200])
        lines = r.json().get("lines", [])
        check("CPU smoke: fixture two lines",
              lines == ["内网离线识别测试", "OFFLINE OCR 12345"], repr(lines))
        check("response carries model label", bool(r.json().get("model", {}).get("label")))

        full, crop = composite_with_decoy()
        r = requests.post(url + "/v1/ocr", data=crop, headers={"Content-Type": "image/png"})
        crop_lines = r.json().get("lines", [])
        check("crop-only send: decoy text absent",
              r.status_code == 200 and not any("67890" in l for l in crop_lines), repr(crop_lines))
        check("crop-only send: card text present",
              any("OFFLINE OCR 12345" in l for l in crop_lines), repr(crop_lines))

        r = requests.post(url + "/v1/ocr/", data=fixture,
                          headers={"Content-Type": "image/png"}, allow_redirects=False)
        check("trailing slash: 404, no redirect", r.status_code == 404 and not r.is_redirect)

        r = requests.post(url + "/v1/ocr", data=fixture, headers={"Content-Type": "text/plain"})
        check("wrong content-type: 415", r.status_code == 415)
        r = requests.post(url + "/v1/ocr", data=b"", headers={"Content-Type": "image/png"})
        check("empty body: 400", r.status_code == 400)
        r = requests.post(url + "/v1/ocr", data=b"not an image",
                          headers={"Content-Type": "image/png"})
        check("undecodable body: 422", r.status_code == 422)
        r = requests.post(url + "/v1/ocr", data=b"\x00" * (8 * 1024 * 1024 + 1),
                          headers={"Content-Type": "image/png"})
        check("oversize body: 413", r.status_code == 413)
        r = requests.get(url + "/v1/ocr")
        check("GET /v1/ocr: 405", r.status_code == 405)
        r = requests.post(url + "/v1/ocr", data=fixture,
                          headers={"Content-Type": "image/png", "X-Api-Version": "0"})
        check("no 3xx anywhere so far", not r.is_redirect)

        origin = {"Origin": "https://ocr.intranet.example"}
        r = requests.get(url + "/v1/info", headers=origin)
        check("allowed origin echoed", r.headers.get("access-control-allow-origin")
              == "https://ocr.intranet.example")
        r = requests.get(url + "/v1/info", headers={"Origin": "https://evil.example"})
        check("other origin not echoed", "access-control-allow-origin" not in r.headers)
        preflight = {"Origin": "https://ocr.intranet.example",
                     "Access-Control-Request-Method": "POST",
                     "Access-Control-Request-Headers": "content-type",
                     "Access-Control-Request-Private-Network": "true"}
        r = requests.options(url + "/v1/ocr", headers=preflight)
        check("preflight allowed + private-network",
              r.status_code == 200
              and r.headers.get("access-control-allow-private-network") == "true"
              and "POST" in r.headers.get("access-control-allow-methods", ""))
        r = requests.options(url + "/v1/ocr", headers={**preflight,
                                                       "Origin": "https://evil.example"})
        check("preflight denied for other origin", r.status_code == 403)
    finally:
        proc.terminate()

    print("== contract tests: token instance ==")
    proc, url = spawn(9124, {"OCR_API_TOKENS": "test-token-123"})
    try:
        fixture = FIXTURE.read_bytes()
        r = requests.post(url + "/v1/ocr", data=fixture, headers={"Content-Type": "image/png"})
        check("no token: 401", r.status_code == 401)
        r = requests.post(url + "/v1/ocr", data=fixture,
                          headers={"Content-Type": "image/png",
                                   "Authorization": "Bearer wrong"})
        check("wrong token: 401", r.status_code == 401)
        r = requests.post(url + "/v1/ocr", data=fixture,
                          headers={"Content-Type": "image/png",
                                   "Authorization": "Bearer test-token-123"})
        check("right token: 200 + lines", r.status_code == 200 and r.json()["lines"])
    finally:
        proc.terminate()

    print()
    if failures:
        print(f"{len(failures)} FAILURES: {failures}")
        sys.exit(1)
    print("all contract tests passed (CPU inference on loopback; GPU path untested)")


if __name__ == "__main__":
    main()
