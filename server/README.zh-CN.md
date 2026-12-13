# 内网 OCR 高级识别服务 1.2.0

与 1.2.0 客户端（网页 + MV3 插件）的「高级识别」对应的自建服务。由组织自管：部署在
内网、自己选模型、自己管访问。客户端默认仍是包内本机识别；本服务完全是可选项。
**本服务不抓取任何 URL、不转发公网、默认只在内存处理。**

## 1. 模型与运行时

- 推理栈：Python 3.10+，ONNX Runtime，模型为 PP-OCRv5 检测 + 识别的 ONNX 权重和
  配套字典。前后处理是客户端 `app/ocr-worker.js` 的逐行移植，同一模型下两端输出一致。
- **模型由部署方准备，不随包分发。** 两个选择：
  - 高级服务（推荐）：PP-OCRv5 **server** 检测/识别模型。用
    `venv/bin/python scripts/fetch_models.py` 从官方固定版本下载并逐字节核验
    （SHA-256 钉死），生成 `models/` 布局；配置示例见 `ocr-server.env.example`。
    server 模型必须配 GPU（CPU 上单图约 15 秒级，不可用）。GPU 链路已验收，
    见 `checks/GPU-ACCEPTANCE-SERVER.zh-CN.md`；真实样本准确率仍需用贵方数据试点。
  - 试点/回环验证：直接复用客户端包里的 `app/vendor/model/`（PP-OCRv5 mobile）。
  模型与字典必须同版本（字典固定 18385 字符；server 与 mobile 字典已核实逐字一致）。
  浏览器端本机识别仍固定使用包内 mobile 权重，不受本服务模型选择影响。
- CPU：`onnxruntime`（默认 `CPUExecutionProvider`）。
- GPU（已于 2026-12-12 在 T4 上验收，见验收记录）：改装 `onnxruntime-gpu`
  （验收用 1.32.0），设 `OCR_PROVIDERS=CUDAExecutionProvider,CPUExecutionProvider`，
  并确认 CUDA/cuDNN 版本与 onnxruntime-gpu 对应。识别少量算子（Slice/Concat）
  回退 CPU 属正常混合执行。上线前在目标 GPU 机上跑 `tests/run_tests.py` 复测。
- 硬件底线（CPU 试点）：2 核 4 GB 内存起；单张 mobile 模型识别实测亚秒级。
  server 模型更大，按实测加配。

## 2. 安装与启动

```bash
python3 -m venv venv
venv/bin/pip install -r requirements-gpu.txt
venv/bin/python scripts/fetch_models.py
cp ocr-server.env.example ocr-server.env
# 先编辑 ocr-server.env 中的允许来源和认证设置，再加载配置。
set -a; . ./ocr-server.env; set +a
PYTHONPATH=. venv/bin/python -m uvicorn ocr_server.app:create_app --factory \
  --host 127.0.0.1 --port 9000        # 回环，前面放 HTTPS 网关
```

监听地址由 `OCR_HOST/OCR_PORT` 控制（默认 127.0.0.1:9000）。**HTTPS 在网关终止**：
本服务只监听回环或内网地址，由 nginx 等同源网关提供客户端已信任的内网证书，
参考 `deploy/nginx-ocr.conf.example`。不要为省事对内网明文 HTTP 开放给非回环地址；
`http://127.0.0.1` / `localhost` 仅供本机测试。

## 3. API 约定（v1）

固定路径，无路径参数，无跳转（多余斜杠返回 404）。错误一律
`{"error":{"code","message"}}`。

| 方法/路径 | 说明 |
| --- | --- |
| `GET /v1/health` | `{"ok":true}`，无需认证。 |
| `GET /v1/info` | 服务名、模型标签与文件名字典大小、推理后端、`disclosure_version`、认证方式、各项上限、留存策略。客户端据此核对两端同一模型版本。 |
| `POST /v1/ocr` | 正文为整张选区图片（`image/png`、`image/jpeg`、`image/webp`、`image/bmp`）。返回 `{"lines":[...],"more":bool,"model":{"label"},"elapsed_ms","server_ms"}`；`more=true` 表示只处理了置信度最高的 80 个区域。 |

请求约束：默认正文 ≤ 8 MiB、解码后 ≤ 4,000 万像素、单边 ≤ 12,000 px；超了返回
413/422。单次识别预算 60 秒（504），并发 2，占满返回 503 让客户端明示失败。

## 4. 认证与来源限制

- **认证**：默认无令牌校验（`auth: "gateway"`），由网关接入组织既有认证授权。
  直接暴露时需设 `OCR_API_TOKENS`（逗号分隔的 Bearer 令牌，常数时间比较），
  此时 `auth: "bearer"`，缺失或错误返回 401。令牌经客户端设置页逐次输入，
  只存内存，不写网页、扩展或配置文件。
- **CORS**：`OCR_ALLOWED_ORIGINS` 只接受精确来源（无通配、不带凭证）。未列来源的
  预检返回 403，正常响应也不回显 `Access-Control-Allow-Origin`。仅在来源已允许的
  前提下响应 `Access-Control-Allow-Private-Network`（Chrome 私网访问预检），
  例如公网地址页面访问回环/私网服务的场景；内网同源部署用不到。
- **浏览器侧的固定行为**（客户端实现，见主 README）：请求路径固定 `/v1/ocr`，
  `redirect: 'error'` 拒绝任何跳转，不带 cookie/凭证，不自动重试。

## 5. 数据处理与留存默认值

- 图片解码、推理、文本返回全部在内存；不写盘、不转存、不转发公网。
- 日志只含方法、路径、状态码和耗时；不记录请求正文、识别文本或令牌。
- 默认无历史、无队列、无结果缓存；进程结束即无痕。若要加运行统计，只记录
  计数类指标，不要记录请求正文；上线前由服务负责人确认实际日志策略，并让
  `/v1/info` 的 `retention` 说明与实际一致。

## 6. 资源与限额（环境变量汇总）

| 变量 | 默认 | 含义 |
| --- | --- | --- |
| `OCR_MAX_BYTES` | 8388608 | 请求正文上限 |
| `OCR_MAX_PIXELS` | 40000000 | 解码后像素上限 |
| `OCR_MAX_SIDE` | 12000 | 单边像素上限（12000 封顶） |
| `OCR_CONCURRENCY` | 2 | 并发推理数，占满即 503 |
| `OCR_TIMEOUT_S` | 60 | 单次推理预算，超时 504 |
| `OCR_THREADS` | 0（运行库默认） | 每会话 intra-op 线程 |
| `OCR_DISCLOSURE_VERSION` | 1 | 上报给客户端的说明版本；说明文案或数据边界实质变化时递增，使旧确认重新提示 |
| `OCR_SERVICE_NAME` / `OCR_MODEL_LABEL` | 见代码 | `/v1/info` 展示名 |

## 7. 验证

```bash
venv/bin/pip install -r requirements-test.txt
venv/bin/python tests/run_tests.py               # 使用完整套件里的 mobile 资产做契约与 CPU 冒烟
```

契约覆盖：API 形状与错误码、无跳转、CORS 允许/拒绝、私网预检、令牌 401/200、
限额 413/415/422/405。CPU 冒烟用合成图实测两行文字及「只识别选区像素」边界。
GPU 路径已在 T4 验收（`checks/GPU-ACCEPTANCE-SERVER.zh-CN.md`）；上线前请在目标 GPU 机、目标 HTTPS、目标 Chrome/Edge 策略下复测。
