"""PP-OCRv5 ONNX inference pipeline.

A faithful Python port of the Web client's ocr-worker.js pre/post-processing,
so the advanced intranet service and the bundled local mode produce the same
text for the same pixels when they run the same models. All processing is in
memory: nothing here writes images, text or credentials to disk or logs.
"""
from __future__ import annotations

import json
import math
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import onnxruntime as ort
from PIL import Image

MAX_SIDE = 3072
DET_SIDE = 960
LINE_LIMIT = 80
DET_MEAN = (0.485, 0.456, 0.406)
DET_STD = (0.229, 0.224, 0.225)


class EngineError(Exception):
    """Model or input problem that is safe to report to the caller."""


@dataclass
class EngineInfo:
    det_model: str
    rec_model: str
    model_label: str
    dictionary_size: int
    providers: list


def _round32(v: float) -> int:
    return max(32, round(v / 32) * 32)


class OcrEngine:
    def __init__(self, det_path: Path, rec_path: Path, dict_path: Path,
                 threads: int = 0, providers=None, model_label: str = ""):
        chars = ["", *json.loads(Path(dict_path).read_text(encoding="utf-8")), " "]
        if len(chars) != 18385:
            raise EngineError("字典版本不匹配")
        options = ort.SessionOptions()
        options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        options.log_severity_level = 3
        if threads > 0:
            options.intra_op_num_threads = threads
            options.inter_op_num_threads = 1
        available = ort.get_available_providers()
        wanted = providers or ["CPUExecutionProvider"]
        use = [p for p in wanted if p in available]
        if not use:
            raise EngineError(f"请求的推理后端不可用: {wanted}; 本机可用: {available}")
        self.det = ort.InferenceSession(str(det_path), sess_options=options, providers=use)
        self.rec = ort.InferenceSession(str(rec_path), sess_options=options, providers=use)
        self.chars = chars
        self.info = EngineInfo(
            det_model=Path(det_path).name,
            rec_model=Path(rec_path).name,
            model_label=model_label or f"{Path(det_path).stem} + {Path(rec_path).stem}",
            dictionary_size=len(chars),
            providers=use,
        )

    # ---------- shared helpers ----------

    @staticmethod
    def _run(session, tensor):
        results = session.run([session.get_outputs()[0].name],
                              {session.get_inputs()[0].name: tensor})
        return results[0]

    @staticmethod
    def _to_input(rgb: np.ndarray, mode: str, used_width: int | None = None) -> np.ndarray:
        """rgb: uint8 (H, W, 3). Returns float32 CHW tensor (1, 3, H, W).

        BGR channel order, normalized. When used_width is given, only that many
        columns are written and the rest stay zero, mirroring the JS client.
        """
        h, w, _ = rgb.shape
        used = w if used_width is None else used_width
        values = np.zeros((3, h, w), dtype=np.float32)
        region = rgb[:, :used, :].astype(np.float32) / 255.0
        for ch in range(3):
            if mode == "det":
                mean, std = DET_MEAN[ch], DET_STD[ch]
            else:
                mean, std = 0.5, 0.5
            values[ch, :, :used] = (region[:, :, 2 - ch] - mean) / std
        return values[np.newaxis, ...]

    # ---------- detection post-processing (port of ocr-worker.js) ----------

    @staticmethod
    def _boxes_from_map(scores: np.ndarray) -> list:
        height, width = scores.shape
        mask = scores >= 0.3
        seen = np.zeros(height * width, dtype=bool)
        boxes = []
        for p in range(height * width):
            if seen[p] or not mask.flat[p]:
                continue
            # Flood fill this component (8-connectivity), like the JS queue walk.
            queue = [p]
            seen[p] = True
            points = []
            total = 0.0
            count = 0
            read = 0
            while read < len(queue):
                i = queue[read]
                read += 1
                x, y = i % width, i // width
                boundary = False
                total += float(scores.flat[i])
                count += 1
                for dy in (-1, 0, 1):
                    for dx in (-1, 0, 1):
                        if not dx and not dy:
                            continue
                        nx, ny = x + dx, y + dy
                        if nx < 0 or nx >= width or ny < 0 or ny >= height or not mask[ny, nx]:
                            boundary = True
                            continue
                        j = i + dy * width + dx
                        if not seen[j]:
                            seen[j] = True
                            queue.append(j)
                if boundary:
                    points.append((x, y))
            if count < 12 or total / count < 0.60:
                continue
            box = OcrEngine._oriented_box(points)
            if box is not None:
                box["score"] = total / count
                boxes.append(box)
        return boxes

    @staticmethod
    def _hull(points: list) -> list:
        points = sorted(points)
        def half(seq):
            line = []
            for px, py in seq:
                while len(line) > 1 and OcrEngine._cross(line[-2], line[-1], (px, py)) <= 0:
                    line.pop()
                line.append((px, py))
            return line[:-1]
        return half(points) + half(list(reversed(points)))

    @staticmethod
    def _cross(a, b, c):
        return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])

    @staticmethod
    def _oriented_box(points: list):
        """Smallest oriented rectangle around a component, then expand it."""
        poly = OcrEngine._hull(points)
        best = None
        for i in range(len(poly)):
            x, y = poly[i]
            x2, y2 = poly[(i + 1) % len(poly)]
            length = math.hypot(x2 - x, y2 - y)
            if not length:
                continue
            u, v = (x2 - x) / length, (y2 - y) / length
            lo, hi, top, bottom = math.inf, -math.inf, math.inf, -math.inf
            for px, py in poly:
                a = px * u + py * v
                b = -px * v + py * u
                lo, hi = min(lo, a), max(hi, a)
                top, bottom = min(top, b), max(bottom, b)
            w, h = hi - lo + 1, bottom - top + 1
            area = w * h
            if best and area >= best["area"]:
                continue
            cx = (hi + lo) * 0.5 * u - (bottom + top) * 0.5 * v
            cy = (hi + lo) * 0.5 * v + (bottom + top) * 0.5 * u
            wide, short = max(w, h), min(w, h)
            if w < h:
                u, v = -v, u
            if u < 0 or (abs(u) < 0.0001 and v < 0):
                u, v = -u, -v
            best = {"cx": cx, "cy": cy, "w": wide, "h": short, "u": u, "v": v, "area": area}
        if not best or best["h"] < 3 or best["w"] < 6:
            return None
        padding = best["area"] * 1.5 / (2 * (best["w"] + best["h"]))
        best["w"] += 2 * padding
        best["h"] += 2 * padding
        return best

    @staticmethod
    def _map_to_image(box, scale_x, scale_y):
        return [
            {
                "x": (box["cx"] + a * box["w"] / 2 * box["u"] - b * box["h"] / 2 * box["v"]) * scale_x,
                "y": (box["cy"] + a * box["w"] / 2 * box["v"] + b * box["h"] / 2 * box["u"]) * scale_y,
            }
            for a, b in ((-1, -1), (1, -1), (1, 1), (-1, 1))
        ]

    # ---------- recognition ----------

    def _line_input(self, full: Image.Image, quad):
        """Affine-resample one detected (possibly tilted) line into a 48px-tall strip."""
        a, b, _, d = quad
        ux, uy = b["x"] - a["x"], b["y"] - a["y"]
        vx, vy = d["x"] - a["x"], d["y"] - a["y"]
        ratio = math.hypot(ux, uy) / max(1.0, math.hypot(vx, vy))
        used_width = min(1024, max(8, math.ceil(48 * ratio)))
        width = max(64, math.ceil(used_width / 32) * 32)
        # Canvas->image affine, as the JS ctx.setTransform inverse implies:
        # image_x = ax*X + cx*Y + a.x ; image_y = bx*X + dx*Y + a.y
        ax, bx = ux / used_width, uy / used_width
        cx, dx = vx / 48, vy / 48
        if not (ax * dx - bx * cx):
            return None
        strip = full.transform((used_width, 48), Image.AFFINE,
                               (ax, cx, a["x"], bx, dx, a["y"]),
                               resample=Image.BILINEAR, fillcolor=(255, 255, 255))
        return self._pad(self._to_input(np.asarray(strip), "rec"), width)

    @staticmethod
    def _pad(tensor, width):
        if tensor.shape[3] == width:
            return tensor
        out = np.zeros((1, 3, tensor.shape[2], width), dtype=np.float32)
        out[:, :, :, :tensor.shape[3]] = tensor
        return out

    def _recognize(self, output: np.ndarray) -> str:
        _, steps, classes = output.shape
        if classes != len(self.chars):
            raise EngineError("识别模型输出与字典不匹配")
        best = output[0].argmax(axis=1)
        text, last = [], -1
        for k in best:
            k = int(k)
            if k and k != last:
                text.append(self.chars[k])
            last = k
        return "".join(text).strip()

    # ---------- full pipeline ----------

    def process(self, image: Image.Image) -> dict:
        """image: RGB PIL image, already bounds-checked. Returns lines + overflow flag."""
        start = time.perf_counter()
        full_res = min(1.0, MAX_SIDE / max(image.width, image.height))
        nw = max(1, round(image.width * full_res))
        nh = max(1, round(image.height * full_res))
        full = image.resize((nw, nh), Image.BILINEAR) if (nw, nh) != image.size else image.copy()

        ratio = min(1.35, DET_SIDE / max(nw, nh))
        dw, dh = _round32(nw * ratio), _round32(nh * ratio)
        det_image = full.resize((dw, dh), Image.BILINEAR)
        det_out = self._run(self.det, self._to_input(np.asarray(det_image), "det"))
        batch, channels, h, w = det_out.shape
        if batch != 1 or channels != 1 or not h or not w:
            raise EngineError("检测模型输出尺寸不符")
        boxes = [{**box, "quad": self._map_to_image(box, nw / w, nh / h)}
                 for box in self._boxes_from_map(det_out[0, 0])]

        more = len(boxes) > LINE_LIMIT
        keep = sorted(boxes, key=lambda b: -b["score"])[:LINE_LIMIT]
        keep.sort(key=lambda b: b["cy"])
        rows = []
        for box in keep:
            row = rows[-1] if rows else None
            if row and abs(box["cy"] - row[0]["cy"]) < max(3, min(box["h"], row[0]["h"]) * 0.35):
                row.append(box)
            else:
                rows.append([box])
        lines = []
        for row in rows:
            fragments = []
            for box in sorted(row, key=lambda b: b["cx"]):
                tensor = self._line_input(full, box["quad"])
                if tensor is not None:
                    text = self._recognize(self._run(self.rec, tensor))
                    if text:
                        fragments.append(text)
            if fragments:
                lines.append("  ".join(fragments))
        return {"lines": lines, "more": more, "elapsed_ms": round((time.perf_counter() - start) * 1000)}
