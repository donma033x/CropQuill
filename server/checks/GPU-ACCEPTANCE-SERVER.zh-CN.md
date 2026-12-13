# 强模型（PP-OCRv5 server）GPU 验收记录 · 2026-12-12

## 结论

PP-OCRv5 **server** 检测 + 识别权重在本服务（交付版 FastAPI 代码、未改动的
engine.py / app.py）上，经真实 HTTP 回环请求在 Tesla T4 上完成中英文样图识别，
判定 **SERVER-BILINGUAL-HTTP-CUDA-VERIFIED**（全部判定项通过）。

## 环境与被测物

- Colab T4（15,360 MiB，驱动 580.82.07），onnxruntime-gpu 1.32.0，
  提供方 `CUDAExecutionProvider,CPUExecutionProvider`。
- 模型：PaddlePaddle 官方 HuggingFace 固定提交，SHA-256 逐字节核验：
  - det `PP-OCRv5_server_det_onnx@dcf248c4` → `10803475a591f7dc…19cfc85`（88,116,791 B）
  - rec `PP-OCRv5_server_rec_onnx@b70df217` → `d9dc333c9c7b042c…55e94752`（84,503,027 B）
- 字典：由 server rec 官方 `inference.yml` 的 `character_dict` 生成，
  与交付包 mobile 字典逐字一致（18,383 字；含起止符共 18,385）。
- 样图：交付包内嵌双语合成图（card_crop.png），期望行
  `内网离线识别测试` / `OFFLINE OCR 12345`。

## 原始结果（验收人 Colab 输出，2026-12-12 23:49 CST）

```
[server-http] {"status": 200, "missing_token_status": 401,
  "raw": ["内网离线识别测试", "OFFLINE  OCR  12345"],
  "normalized": ["内网离线识别测试", "OFFLINE OCR 12345"], "http_ms": 3227}
[http-profiles] {"det": {"events": {"CUDAExecutionProvider": 264}, "cpu_ops": {}},
  "rec": {"events": {"CUDAExecutionProvider": 900, "CPUExecutionProvider": 8},
          "cpu_ops": {"Slice": 4, "Concat": 4}}}
[cpu-control] {"lines": ["内网离线识别测试", "OFFLINE  OCR  12345"], "agree": true}
[timings] {"server_gpu":  {"first_s": 2.066, "warm_median_s": 0.305},
           "server_cpu":  {"first_s": 16.726, "warm_median_s": 15.666},
           "mobile_gpu":  {"first_s": 2.539, "warm_median_s": 0.240}}
[verdict] {"verdict": "SERVER-BILINGUAL-HTTP-CUDA-VERIFIED", "fails": []}
```

## 解读

- 中文行逐字正确；GPU 与 CPU 输出一致；无令牌请求按预期 401。
- 检测 264 个节点事件全部在 CUDA；识别 900 个 CUDA + 8 个 CPU
  （Slice/Concat，混合执行，属正常回退）。
- 热跑中位数（该样图）：server GPU 0.305 s，mobile GPU 0.240 s（强模型贵约 65 ms）；
  server CPU 15.666 s，说明 server 权重在 CPU 上不可用级缓慢，**server 模型必须配 GPU**。
- 首次调用 2.0–2.5 s（含 CUDA 内核预热）；`http_ms` 含排队与编解码。
- 已知排版差异：server 检测会把宽松排版的英文行切成多个片段，引擎按设计用双空格
  拼接（原始输出 `OFFLINE  OCR  12345`）。token 级识别内容正确，属检测分段差异；
  验收对英文行按空白归一化判定，中文行逐字判定。

## 复杂中文配对基准（同日，同一 T4，同一引擎代码，配对比较）

数据集：ChineseOCRBench（Apache-2.0，固定版本 857e91af，SHA-256 核验）抽样
160 张真实中文场景图（ReCTS 招牌 120 + ESTVQA 40，种子 42）+ 21 张合成压力图
（小字/模糊/噪点/低对比/旋转/密集/生僻字/繁体/标点混排，34 行已知答案）。

| 集合 | 指标 | server | mobile |
| --- | --- | --- | --- |
| ReCTS (120) | 逐字命中 | 90（75.0%） | 52（43.3%） |
| | 部分正确 / 漏失 | 14 / 16 | 16 / 52 |
| | 平均 CER | 0.152 | 0.461 |
| ESTVQA (40) | 逐字命中 | 30（75.0%） | 24（60.0%） |
| | 部分正确 / 漏失 | 5 / 5 | 9 / 7 |
| | 平均 CER | 0.123 | 0.186 |
| 合成 (34 行) | 逐字命中 / 漏行 | 32 / 0 | 30 / 0 |
| | 平均 CER | 0.015 | 0.019 |

- 合计逐字命中：server 120/160（75%）vs mobile 76/160（47.5%）；
  两版结论不同的案例 55 个，几乎全是 server 对 mobile 漏失的补救。
- 漏失归因（启发式）：ReCTS 上 mobile 的 52 个漏失里约 40 个是检测没框到，
  server 的 16 个里约 10 个；强模型的优势主要来自小字/美术字检测。
- 共同难点（两版都错，30 例）：竖排对联、强美术字、特殊间隔符，
  两版检测器都不覆盖，属架构性限制而非权重差距。
- 耗时中位数（T4）：真实图 server 0.489 s vs mobile 0.470 s；合成 0.620 vs 0.449。
  强模型每图约贵 20–170 ms，远小于它带来的命中率差距。
- 准确率与提供方无关（GPU/CPU 输出已验证一致）；本次为配对基准，仍建议用贵方
  真实业务样本做最终准确率验收。

## 未覆盖（上线验收缺口）

- 贵方真实业务样本的准确率与负载（本记录为公开评测集 + 合成压力图）。
- 目标内网 HTTPS / 组织认证 / 网关、目标 Chrome·Edge 企业策略下浏览器到 GPU 的
  端到端链路。
- 并发负载、显存占用与长稳运行。
