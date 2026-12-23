<div align="center">

# 棱镜验真 · PrismAudit

**Clean-Room LLM & 生图 API 中转站多维取证与渠道质检台**

[English](README.md) | **简体中文**

[![CI](https://github.com/leanhngua061201-droid/prism-audit/actions/workflows/ci.yml/badge.svg)](https://github.com/leanhngua061201-droid/prism-audit/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/leanhngua061201-droid/prism-audit?logo=github)](https://github.com/leanhngua061201-droid/prism-audit/releases)
[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

</div>

---

## 为什么做 PrismAudit？

第三方 API 中转站常见四类黑箱套利：**换核掺假**（小模型/跨厂模型冒充旗舰）、**暗降配置**（锁死思考深度、静默截断上下文、注入隐藏系统提示词、多账号号池缓存归零）、**生图洗包降档**（剥离原生透明通道或伪造灰白棋盘格、低画质充高画质、局部编辑原图透传）、以及**看题下菜**（识别固定测试题走官方号、日常干活切廉价池）。

**PrismAudit（棱镜验真）** 将「单次密码学取证」与「日常真实业务抽检 + 渠道长期信誉档案」合一：
- **零外部运行时依赖**：纯 TypeScript 实现 PNG/JPEG/WebP 二进制解包、RFC 8949 CBOR、ISO/IEC 19566-5 JUMBF、Node 24 原生 `COSE_Sign1` + X.509 证书链 + RFC 3161 TSA 时间戳核验。
- **双轨独立裁定（拒绝单一黑箱总分误杀）**：真伪凭证 / 完整性 / 型号特指度 / 指令履约独立定级，不把「缺少凭证」直接冤判为「伪造」，也不把「官方系列签章」夸大为「精确子型号证实」。
- **三平台单文件离线运行 + 中英双语界面 (`中文 / EN`)**：基于 `esbuild` + Node 24 原生 `node:sea` 自动打包 **Windows (`x64`) / macOS (`Apple Silicon`) / Linux (`x64`)** 单文件可执行程序，离线验签零外网、API Key 零落盘。

---

## 核心功能

### 1. 文本大模型 · 10 维取证 + 单 Token 行为指纹归因 (`v1.3`)
- **真伪信任等级 (`S / A / B / C / F`) + 硬伪造否决门**：加密思考签名字节篡改照收、声称多模态旗舰却明确不支持视觉输入、跨厂词表斜率穿帮或响应协议伪造，直接一票否决。
- **实战干活适配度 (`0–100`)**：独立诊断思考档锁死、上下文静默截断、号池混流与缓存粘性（未测雷达维度诚实显示 `未测 / N/A`，不虚报默认分）。
- **单 Token 行为指纹权重归因（*One Token Is Enough*, `arXiv:2607.10252`）**：
  - **免 `logprobs` 依赖**：严格按论文原版 PAMELA `v1.0.0` 协议在 `temperature=1.0` 下采集极低耗单字回答，内置四协议思考关闭/回退适配、保守并发 429 自动降速与 Split-Half 有限样本噪声下界校准。
  - **内置 + 无限扩展指纹库**：默认内置 CC-BY-4.0 主流中海外模型参考分布（Claude 4.5 / GPT-4o / Gemini 2.5 / DeepSeek / Qwen3 / GLM-4.5 / Kimi-K2 / Llama 3.1 / Mistral），附带 `scripts/build-fingerprint-gallery.mjs` 可一键离线导入 **166+ 模型 Zenodo 完整库**，并支持界面一键用官 Key 采集保存 2026 新代模型（如 DeepSeek-V4 / GLM-5.5）。
- **10 项原创无代码执行探针**（零 `node:vm` 风险、零国内区域梗误杀）：
  1. `crypto-handshake`：思考签名触发、字节篡改验签回传、双工具并发与 HTTP 响应头取证
  2. `optical-captcha`：纯 TS `zlib` 实时绘制 440×200 四色象限 + 6 位无歧义字符倒序视觉校验
  3. `codec-ratio`：`1×` vs `2×` 斜率法二维词表坐标 + 隐形系统提示词截距反推
  4. `logic-forge`：栈式字节码虚拟机 / DAG 最短路径 / 4×4 唯一解排班 / 动态多步密码本
  5. `audit-review`：动态工程代码静态除错（令牌桶 / 区间合并 / 滑动窗口）
  6. `effort-ladder`：障碍网格 DP 思考深度弹性梯度对照
  7. `temporal-horizon`：全球科技里程碑（封闭四选一 + `UNKNOWN` 弃权）+ 虚构编号防幻觉
  8. `context-retention`：32K / 64K / 96K / 128K 多点分散入账/冲正/扣减流水账本聚合
  9. `cohort-telemetry`：流式 TTFT / TPS、双峰混流聚类、条件注入差值与 Hellinger/JSD DNA 矩阵
  10. `cache-endurance`：动态随机 JSON Schema 多轮 Prompt Cache 粘性验证
- **多渠道匿名竞技场 (`Arena Compare`)**：同题盲测多家中转站并保存脱敏参考基线。

### 2. 出图模型 · C2PA 2.2 密码学取证与渠道质检台 (`v1.2`)
- **内置 C2PA Conformance Program 官方信任根**：
  - 集成 **38 个官方签名根/中间 CA + 27 个官方 TSA 时间戳 CA**（覆盖 OpenAI、Google、Adobe、DigiCert、SSL.com、Trufo、Sony、Leica、Nikon、Microsoft 等主流厂商），执行完整 X.509 父证书公钥链密码学验证。
  - 支持 **PNG (`caBX`)**、**多段 JPEG XT (`APP11`, >64 KB JUMBF 自动重组)**、**WebP (`C2PA`)**。
  - 完整校核 `COSE_Sign1`（`PS256/384/512`、`ES256/384/512`、`Ed25519`）、`c2pa.claim.v2` 声明哈希、整图文件字节绑定 `SHA-256`（改 1 像素合法 CRC 必触发 `FILE_BINDING_MISMATCH`），严格分离 `c2pa.actions` 声明时间与 `RFC 3161` 可信 TSA 时间戳。
- **四种实战质检模式**：
  - **单图取证 / 干活直出**：支持 8 选 4 随机色片（1,680 种防缓存组合）+ 原生 4 通道 RGBA 真透明/假棋盘格检测 + `1024×1024` 局部编辑外部像素保真检测；更支持**直接填日常真实工作提示词**，出图直接无损下载干活，后台无缝同步完成 C2PA 与哈希取证，破解中转商「看题下菜」。
  - **历史原图批量离线扫雷**：一键拖入多张图片或整个日常出图目录（**0 联网、0 费用**），毫秒级全量扫描 C2PA 凭证覆盖率、完整性异常、ComfyUI/SD 残留元数据与 `SHA-256` 重复交付统计，支持导出 CSV / JSON 取证报表。
  - **多渠道匿名盲测 + 卷帘放大镜**：内置 3 套双语高难预设（高密微字海报 / 多物体精确计数 / 玻璃微距材质），同题隐藏渠道来源随机洗牌，提供左右滑动卷帘 + `1× / 2×` 同步缩放、盲选可用/最佳后揭晓真实渠道与 C2PA 账单。
  - **渠道长期信誉档案**：本地脱敏沉淀各渠道累计检出量、官方凭证覆盖率、完整性异常率、重复交付率、用户盲评可用率与**有效成图成本**（`单价 ÷ 可用率`）。

---

## 界面预览

| 全维取证主台（支持右上角一键切换中/英） | 出图验真 · C2PA 密码学质检 |
| :---: | :---: |
| ![全维取证主台](docs/images/ui-overview.png) | ![出图验真](docs/images/ui-image-forensics.png) |

| 多渠道匿名盲测 & 卷帘对比 |
| :---: |
| ![匿名盲测卷帘](docs/images/ui-blind-compare.png) |

---

## 快速开始

### 方式 A：直接下载三平台单文件版（无需安装 Node.js）

前往 [Releases](https://github.com/leanhngua061201-droid/prism-audit/releases) 页面下载由 GitHub Actions 公开透明构建的对应平台单文件（可对照 `SHA256SUMS.txt` 校验完整性）：

| 平台 | 文件名 | 启动方式 |
| :--- | :--- | :--- |
| **Windows (x64)** | `PrismAudit-win-x64.exe` | 双击直接打开本地浏览器控制台 |
| **macOS (Apple Silicon)** | `PrismAudit-macos-arm64` | `chmod +x ./PrismAudit-macos-arm64 && ./PrismAudit-macos-arm64`（若 Gatekeeper 拦阻可先 `xattr -d com.apple.quarantine ./PrismAudit-macos-arm64`） |
| **Linux (x64)** | `PrismAudit-linux-x64` | `chmod +x ./PrismAudit-linux-x64 && ./PrismAudit-linux-x64` |

### 方式 B：从源码运行与打包（Node.js 24+）

```bash
git clone https://github.com/leanhngua061201-droid/prism-audit.git
cd prism-audit
npm ci

# 类型检查与完整单元测试（含对抗模拟实验室 + 多段 JPEG C2PA 密码学测试）
npm run typecheck
npm test

# 本地开发运行（监听 127.0.0.1，自动打开控制台）
npm run dev

# 为当前系统打包单文件可执行程序（win-x64 / macos-arm64 / linux-x64）
npm run pack
```

> 若本地有额外真实厂商 C2PA 原图样本，可通过环境变量 `PRISM_C2PA_FIXTURES_DIR=/path/to/samples npm test` 触发扩展回归测试。

---

## 安全与隐私设计

- **严格本地回环隔离**：HTTP/SSE 控制台仅绑定 `127.0.0.1`，强校验 `Host` / `Origin` 并启用每会话随机 `X-Prism-Token` 认证。
- **密钥零落盘**：API Key 仅存活于单次审计任务闭包内存，所有日志、SSE 事件流、本地信誉档案、导出 JSON/HTML/CSV 均自动递归脱敏。
- **SSRF 防护**：拦截云元数据网段（如 `169.254.169.254`），默认保护内网地址不被意外探测。
- **证据边界诚实原则**：C2PA 官方凭证目前通常仅签发至厂商/模型系列（`family-only`），PrismAudit 会如实标注「系列已证实，精确子型号未由凭证独立证实」，绝不过度推断。
- 漏洞披露与本地安全边界详阅 [SECURITY.md](SECURITY.md)。

---

## 第三方归属与协议

- 本项目源码基于 [MIT License](LICENSE) 开源。
- [src/image/trust-lists.json](src/image/trust-lists.json) 来源于 [C2PA Conformance Program Public Trust Lists](https://github.com/c2pa-org/conformance-public) 公开信任根列表。
- [src/data/one-token-refs.json](src/data/one-token-refs.json) 来源于 Tomáš Bruckner 论文 *One Token Is Enough*（`arXiv:2607.10252`，Zenodo `DOI 10.5281/zenodo.21278557`，**CC-BY-4.0**），规范化结构参考 `ToseaAI/llm-fingerprint-detector`（MIT）。
- [tests/fixtures/c2pa_test_ca.jpg](tests/fixtures/c2pa_test_ca.jpg) 来源于 [contentauth/c2pa-rs](https://github.com/contentauth/c2pa-rs)（Apache-2.0 OR MIT 公开测试样图）。
