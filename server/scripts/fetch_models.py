#!/usr/bin/env python3
"""下载并核验 PP-OCRv5 server ONNX 权重与配套字典。

来源为 PaddlePaddle 官方 HuggingFace 仓库的固定提交，SHA-256 逐字节核验，
不符即中止。生成布局：

    models/server_det.onnx      检测权重
    models/server_rec.onnx      识别权重
    models/dictionary.json      由识别模型官方 inference.yml 的 character_dict 生成
                                （18383 字；引擎加起止符后为 18385，与客户端字典一致）

用法：venv/bin/python scripts/fetch_models.py [--out models]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import urllib.request
from pathlib import Path

MODELS = {
    "server_det.onnx": (
        "https://huggingface.co/PaddlePaddle/PP-OCRv5_server_det_onnx/"
        "resolve/dcf248c4dcc064c6d030db241255f9e8fbc6733a/inference.onnx",
        "10803475a591f7dc623e24670fb5752ec94d39a1f8cf069aac1b6f0ce19cfc85"),
    "server_rec.onnx": (
        "https://huggingface.co/PaddlePaddle/PP-OCRv5_server_rec_onnx/"
        "resolve/b70df217f4fd99d14f970bad092cebe7d74cc4d1/inference.onnx",
        "d9dc333c9c7b042c6dffb8e33d72b6f65c9c1d463d0a3c2f78174fea55e94752"),
}
REC_YML = (
    "https://huggingface.co/PaddlePaddle/PP-OCRv5_server_rec_onnx/"
    "resolve/b70df217f4fd99d14f970bad092cebe7d74cc4d1/inference.yml")


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def fetch(url: str, dest: Path, want: str | None) -> None:
    if dest.exists() and (want is None or sha256(dest) == want):
        print(f"[skip] {dest.name} 已存在且校验通过", flush=True)
        return
    print(f"[下载] {dest.name} ...", flush=True)
    urllib.request.urlretrieve(url, dest)
    if want is not None and sha256(dest) != want:
        dest.unlink()
        raise SystemExit(f"校验失败：{dest.name} SHA-256 与官方固定值不符，已删除")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default=str(Path(__file__).resolve().parent.parent / "models"))
    args = parser.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    for name, (url, want) in MODELS.items():
        fetch(url, out / name, want)
    yml = out / "server_rec.yml"
    fetch(REC_YML, yml, None)
    import yaml
    chars = yaml.safe_load(yml.read_text(encoding="utf-8"))["PostProcess"]["character_dict"]
    if len(chars) != 18383:
        raise SystemExit(f"字典尺寸异常：{len(chars)}（应为 18383）")
    (out / "dictionary.json").write_text(json.dumps(chars, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"ok": True, "out": str(out),
                      "files": sorted(p.name for p in out.iterdir()),
                      "dictionary_chars": len(chars) + 2}, ensure_ascii=False), flush=True)
