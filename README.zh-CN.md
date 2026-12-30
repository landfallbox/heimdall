# Heimdall

**本地 OpenAI 兼容模型路由器 · VS Code Copilot BYOK 一键同步 · 并行 Agent 任务收件箱**

[![Latest Release](https://img.shields.io/github/v/release/landfallbox/heimdall)](https://github.com/landfallbox/heimdall/releases/latest)
[![CI](https://github.com/landfallbox/heimdall/actions/workflows/ci.yml/badge.svg)](https://github.com/landfallbox/heimdall/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-lightgrey)

[English](README.md) | 简体中文

Heimdall 解决了一个很实际的多供应商痛点：在 VS Code Copilot BYOK 等客户端里，同一个模型配置多个供应商不仅容易冲突，手动维护模型元信息（上下文窗口、视觉、工具调用、价格）也非常繁琐。

Heimdall 在本地启动一个统一的 OpenAI 兼容端点：

```text
http://127.0.0.1:4000/v1/chat/completions
```

客户端只需要对接这个稳定的本地地址，底层的轻量级 **Rust 路由器**会自动完成供应商优先级调度、故障回退、熔断恢复、用量统计和配置热重载。

## 界面预览

![Heimdall 概览](docs/assets/overview.png)

| 供应商优先级与回退 | 用量与成本统计 | 并行 Agent 收件箱 |
| --- | --- | --- |
| ![供应商优先级](docs/assets/providers.png) | ![用量与成本统计](docs/assets/usage.png) | ![Agent 收件箱](docs/assets/inbox.png) |

## 核心特性

- **多供应商优先级与自动回退**：按模型配置供应商顺序。在超时、网络异常、`408`/`409`/`425`/`429` 及 `5xx` 时自动切换（仅在流式响应开始前），并按供应商/模型维度独立熔断与恢复探测。
- **VS Code Copilot 一键同步**：保存配置后自动将启用的模型合并进 VS Code 的 `chatLanguageModels.json`（独立的 `Heimdall` provider），不影响其他 provider 和已有密钥引用。
- **用量与成本/缓存节省统计**：按日/周/月统计 Token 用量、缓存命中与节省估算、30 天趋势及供应商/模型分布；数据以 JSONL 存储在本地，不记录提示词或模型输出正文。
- **模型信息与价格自动同步**：内置 OpenAI、DeepSeek（含峰谷时段计费）、Anthropic、Google Gemini、Kimi、GLM、小米 MiMo 等目录，后台每 24 小时自动刷新，同时保留离线兜底表。
- **多协议格式代理**：支持 `POST /v1/chat/completions`、`/v1/responses`、`/v1/embeddings` 及自定义端点，支持 Chat Completions 与 Responses 之间的非流式自动转换。
- **并行 Agent 任务收件箱（可选伴侣模块）**：当你同时开着多个 AI 编程会话时，集中查看哪些任务刚刚完成、哪些需要优先关注。
- **本地优先与隐私安全**：强制要求本地 Bearer Token，配置修改热重载无需重启，开机自启默认关闭，结构化日志自动排除 API Key、请求头与响应体。

## 快速开始（用户）

1. 前往 [GitHub Releases](https://github.com/landfallbox/heimdall/releases/latest) **下载安装包**：
   - **Windows**：`heimdall-Setup-<version>.exe`（自包含 Rust 安装器）
   - **macOS**：Universal `.dmg`（支持 Intel 与 Apple Silicon）
   > 未签名版本首次打开时，系统可能会提示 SmartScreen 或 Gatekeeper 警告。
2. **启动 Heimdall**，打开 **Vendor Settings**。
3. 按优先级添加上游供应商（Base URL、API Key、请求格式、模型 ID），并设置本地的 `router.apiKey`。
4. 将客户端指向本地端点，或在 Application 页面开启 **Sync models to VS Code**：
   - Base URL：`http://127.0.0.1:4000/v1`
   - API Key：你设置的本地 `router.apiKey`

完整的配置字段、VS Code 同步规则、回退边界和数据目录说明请查看 [配置与行为参考](docs/configuration.md)。

## 快速开始（开发）

环境要求：**Node.js `>= 22.18.0`** 以及 `rust-toolchain.toml` 指定的 **Rust 工具链**。

```powershell
git clone https://github.com/landfallbox/heimdall.git
cd heimdall
npm ci
npm run gui
```

`npm run gui` 会启动完全隔离的开发版应用（`Heimdall Dev`，默认端口 `4100`），数据位于仓库内的 `.dev-data/` 并自动填充演示数据（配置、30 天用量、日志与收件箱），不会影响已安装的生产版或你真实的 VS Code 配置。

架构说明、构建打包、测试门禁和发版流程请查看 [开发与发版指南](docs/development.md)。

## 文档导航

- [配置与行为参考](docs/configuration.md)（英文）— 配置字段、请求格式、VS Code 同步、目录刷新、回退边界与数据目录
- [开发与发版指南](docs/development.md)（英文）— 开发隔离环境、Rust + Electron 架构、测试、打包与 CI/发版
- [贡献指南](CONTRIBUTING.md)（英文）— 工程规范、PR 检查清单与设计原则
- [安全策略](SECURITY.md)（英文）— 漏洞报告与密钥安全

## 贡献

欢迎提交 Issue、Bug 反馈和 Pull Request！请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，安全漏洞请通过 [SECURITY.md](SECURITY.md) 中的私密渠道报告。

## 开源协议

MIT — 详见 [LICENSE](LICENSE)。
