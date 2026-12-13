# 第三方资源

## PP-OCRv5 mobile ONNX（Apache License 2.0）

PaddlePaddle / PaddleOCR。检测和识别权重原样随包分发；模型卡片和配置原件位于 `vendor/model/cards/`。`dictionary.json` 由识别模型 `rec.yml` 的 `PostProcess.character_dict` 转为 JSON，字符及顺序未变。许可全文位于 `vendor/model/LICENSE`。

| 包内文件 | 官方模型卡及固定版本 | 官方权重 SHA-256 |
| --- | --- | --- |
| `vendor/model/det.onnx` | https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_det_onnx/tree/e6f4fa85f00e168c862bc462aebca69eef9b3d3d | `a431985659dc921974177a95adcfbb90fd9e51989a5e04d70d0b75f597b6e61d` |
| `vendor/model/rec.onnx` | https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_rec_onnx/tree/ed152b8b495f84de93cda5709d768548a9127622 | `da72dc72ca4dc220df0dfde68c1dedc31c58d3e76a25871122e5056227d50092` |

## ONNX Runtime Web 1.31.1（MIT）

Copyright (c) Microsoft Corporation. All rights reserved. 本包中的 `vendor/ort/` 实际运行文件是 `onnxruntime-web@1.31.1` npm 包 `dist/` 中未修改的 WASM 版三件套。许可证和上游第三方声明分别在 `vendor/ort/licenses/LICENSE` 和 `vendor/ort/licenses/ThirdPartyNotices.txt`。

- 源码与版本：https://github.com/microsoft/onnxruntime/tree/v1.31.1
- npm 元数据：https://registry.npmjs.org/onnxruntime-web/1.31.1
- npm 完整性：`sha512-5GeH+bWQ+HxM10z7erGlsWqryrwMbSvm/1tkIsKTT48g0fI19VXVVC435t4t7VsPdSQeS7NmuZPXrQ73k82URw==`

本包的工作区、截图插件和 OCR 前后处理是单独实现的。未复制 Glass OCR 或 image-reader 的实现，未捆绑 OpenCV.js、外部字体或遥测组件。
