"""内网 OCR 高级识别服务 (advanced intranet OCR service).

Configuration is entirely through environment variables (see server README):

  OCR_HOST / OCR_PORT            listen address (default 127.0.0.1:9000)
  OCR_DET_MODEL / OCR_REC_MODEL / OCR_DICTIONARY
                                 model + dictionary paths (required, no defaults)
  OCR_MODEL_LABEL                human label reported by /v1/info
  OCR_PROVIDERS                  comma list, e.g. "CPUExecutionProvider" or
                                 "CUDAExecutionProvider,CPUExecutionProvider"
  OCR_THREADS                    intra-op threads per session (0 = runtime default)
  OCR_ALLOWED_ORIGINS            comma list of exact browser origins allowed to
                                 call the API, e.g. "https://ocr.intranet.example".
                                 No wildcards. Empty = no browser origin allowed.
  OCR_API_TOKENS                 comma list of accepted bearer tokens.
                                 Empty = no bearer check (put org auth at the gateway).
  OCR_MAX_BYTES                  request body cap (default 8388608 = 8 MiB)
  OCR_MAX_PIXELS                 decoded pixel cap (default 40000000)
  OCR_MAX_SIDE                   decoded side cap in px (default 12000)
  OCR_CONCURRENCY                simultaneous inferences (default 2)
  OCR_TIMEOUT_S                  per-request inference budget in seconds (default 60)
  OCR_DISCLOSURE_VERSION         reported to clients so their first-use disclosure
                                 text can version-match the deployment (default 1)
  OCR_SERVICE_NAME               label reported by /v1/info for display purposes
"""
from __future__ import annotations

import asyncio
import hmac
import os
import time
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from PIL import Image, UnidentifiedImageError

from .engine import EngineError, OcrEngine

MAX_SIDE = 12000  # hard ceiling; OCR_MAX_SIDE can only lower it
ALLOWED_TYPES = {"image/png", "image/jpeg", "image/webp", "image/bmp", "image/x-ms-bmp"}


def _csv(name: str) -> list:
    return [part.strip() for part in os.environ.get(name, "").split(",") if part.strip()]


class Settings:
    def __init__(self):
        self.det_model = os.environ.get("OCR_DET_MODEL", "")
        self.rec_model = os.environ.get("OCR_REC_MODEL", "")
        self.dictionary = os.environ.get("OCR_DICTIONARY", "")
        self.model_label = os.environ.get("OCR_MODEL_LABEL", "")
        self.providers = _csv("OCR_PROVIDERS") or ["CPUExecutionProvider"]
        self.threads = int(os.environ.get("OCR_THREADS", "0"))
        self.allowed_origins = set(_csv("OCR_ALLOWED_ORIGINS"))
        self.tokens = _csv("OCR_API_TOKENS")
        self.max_bytes = int(os.environ.get("OCR_MAX_BYTES", str(8 * 1024 * 1024)))
        self.max_pixels = int(os.environ.get("OCR_MAX_PIXELS", "40000000"))
        self.max_side = min(int(os.environ.get("OCR_MAX_SIDE", str(MAX_SIDE))), MAX_SIDE)
        self.concurrency = max(1, int(os.environ.get("OCR_CONCURRENCY", "2")))
        self.timeout_s = float(os.environ.get("OCR_TIMEOUT_S", "60"))
        self.disclosure_version = os.environ.get("OCR_DISCLOSURE_VERSION", "1")
        self.service_name = os.environ.get("OCR_SERVICE_NAME", "intranet-ocr-advanced")


def error(status_code: int, code: str, message: str) -> JSONResponse:
    return JSONResponse({"error": {"code": code, "message": message}}, status_code=status_code)


def create_app(settings: Settings | None = None) -> FastAPI:
    cfg = settings or Settings()
    for path in (cfg.det_model, cfg.rec_model, cfg.dictionary):
        if not path or not Path(path).is_file():
            raise SystemExit(f"模型文件缺失：{path!r}（设置 OCR_DET_MODEL / OCR_REC_MODEL / OCR_DICTIONARY）")

    app = FastAPI(title="Intranet OCR advanced service", docs_url=None, redoc_url=None,
                  openapi_url=None, redirect_slashes=False)
    engine = OcrEngine(Path(cfg.det_model), Path(cfg.rec_model), Path(cfg.dictionary),
                       threads=cfg.threads, providers=cfg.providers, model_label=cfg.model_label)
    semaphore = asyncio.Semaphore(cfg.concurrency)

    # ----- strict CORS, exact origins only, no credentials -----
    @app.middleware("http")
    async def cors(request: Request, call_next):
        origin = request.headers.get("origin")
        allowed = origin in cfg.allowed_origins if origin else False
        if request.method == "OPTIONS" and "access-control-request-method" in request.headers:
            if not allowed:
                return error(403, "origin_not_allowed", "此来源未被服务允许。")
            response = JSONResponse({})
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Access-Control-Allow-Methods"] = "GET, POST"
            response.headers["Access-Control-Allow-Headers"] = "authorization, content-type"
            response.headers["Access-Control-Max-Age"] = "600"
            # Chrome Private Network Access preflight: only answer it for an
            # origin that is already allowed.
            if request.headers.get("access-control-request-private-network") == "true":
                response.headers["Access-Control-Allow-Private-Network"] = "true"
            response.headers["Vary"] = "Origin"
            return response
        response = await call_next(request)
        if origin:
            response.headers["Vary"] = "Origin"
            if allowed:
                response.headers["Access-Control-Allow-Origin"] = origin
        return response

    def authorized(request: Request) -> bool:
        if not cfg.tokens:
            return True
        header = request.headers.get("authorization", "")
        scheme, _, token = header.partition(" ")
        if scheme.lower() != "bearer" or not token:
            return False
        return any(hmac.compare_digest(token, known) for known in cfg.tokens)

    def limits() -> dict:
        return {"max_bytes": cfg.max_bytes, "max_pixels": cfg.max_pixels,
                "max_side": cfg.max_side, "line_limit": 80, "timeout_s": cfg.timeout_s}

    @app.get("/v1/health")
    async def health():
        return {"ok": True}

    @app.get("/v1/info")
    async def info():
        return {
            "service": cfg.service_name,
            "api": "v1",
            "model": {"label": engine.info.model_label,
                      "det": engine.info.det_model,
                      "rec": engine.info.rec_model,
                      "dictionary_size": engine.info.dictionary_size,
                      "providers": engine.info.providers},
            "disclosure_version": cfg.disclosure_version,
            "auth": "bearer" if cfg.tokens else "gateway",
            "limits": limits(),
            "retention": "in-memory only: images, text and credentials are never logged or stored",
        }

    @app.post("/v1/ocr")
    async def ocr(request: Request):
        if not authorized(request):
            return error(401, "unauthorized", "缺少或错误的访问令牌。")
        content_type = request.headers.get("content-type", "").split(";")[0].strip().lower()
        if content_type not in ALLOWED_TYPES:
            return error(415, "unsupported_media_type", "只接受 PNG、JPEG、WebP 或 BMP 图片正文。")
        declared = request.headers.get("content-length")
        if declared is not None and int(declared) > cfg.max_bytes:
            return error(413, "too_large", f"图片超过 {cfg.max_bytes} 字节上限。")
        body = await request.body()
        if len(body) > cfg.max_bytes:
            return error(413, "too_large", f"图片超过 {cfg.max_bytes} 字节上限。")
        if not body:
            return error(400, "empty", "请求正文为空。")
        try:
            import io
            image = Image.open(io.BytesIO(body))
            image.load()
            image = image.convert("RGB")
        except (UnidentifiedImageError, ValueError, OSError):
            return error(422, "bad_image", "无法解码图片。")
        if image.width > cfg.max_side or image.height > cfg.max_side \
                or image.width * image.height > cfg.max_pixels:
            return error(422, "too_big",
                         f"图片尺寸超限（最多 {cfg.max_pixels} 像素，单边 {cfg.max_side}）。")

        try:
            await asyncio.wait_for(semaphore.acquire(), timeout=0.05)
        except asyncio.TimeoutError:
            return error(503, "busy", "服务正忙，请稍后再试。")
        started = time.perf_counter()
        try:
            loop = asyncio.get_running_loop()
            result = await asyncio.wait_for(
                loop.run_in_executor(None, engine.process, image), timeout=cfg.timeout_s)
        except asyncio.TimeoutError:
            return error(504, "timeout", "识别超时。")
        except EngineError as exc:
            return error(500, "engine", str(exc))
        except Exception:
            return error(500, "engine", "识别失败。")
        finally:
            image.close()
            semaphore.release()
        return {"lines": result["lines"], "more": result["more"],
                "model": {"label": engine.info.model_label},
                "elapsed_ms": result["elapsed_ms"],
                "server_ms": round((time.perf_counter() - started) * 1000)}

    return app


def main():
    import uvicorn
    host = os.environ.get("OCR_HOST", "127.0.0.1")
    port = int(os.environ.get("OCR_PORT", "9000"))
    # Access log carries method, path, status and timing only: no bodies,
    # no recognized text, no tokens.
    uvicorn.run(create_app(), host=host, port=port, log_level="info",
                proxy_headers=False, forwarded_allow_ips=None)


if __name__ == "__main__":
    main()
