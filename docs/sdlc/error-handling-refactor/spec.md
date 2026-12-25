# Spec: issue-146 Error Handling Refactor

## 1. 错误分类

### A. 上游厂商错误（单个 vendor 直接响应）
- 现状：上游返回非 2xx 时，响应体和状态码原样透传给客户端（仅加 `x-router-vendor` 头）。**这部分保持现状**。
- 边界：若上游响应体超过 `MAX_UPSTREAM_ERROR_BYTES`（64 KiB），截断后透传。

### B. 全 vendor 失败聚合（All vendors failed）
- 现状：无论超时、限流、上游 5xx，统一返回 `502 Bad Gateway` + 固定文案。
- 目标：按失败原因聚合映射：
  - 全部为超时（`AbortError` / fetch timeout）→ `504 Gateway Timeout`，文案说明全部超时。
  - 全部为网络错误（非超时）→ 保留 `502`。
  - 全部为同一上游状态码（如全 429 / 全 401 / 全 500）→ 直接采用该状态码。
  - 混合状态 → 保留 `502`，但保留 `failures` 数组供排查。
- 响应仍保持 OpenAI 兼容结构：`{"error": {message, type, request_id, failures}}`，`type: "router_error"`。

### C. Router 自身错误
- 协议转换失败（protocol conversion）→ 400 + 第一个失败的 message/type（现状）。
- 入参非法 / 配置损坏 → 400 `router_error`。
- 所有 Router 内部错误统一带 `"type": "router_error"`，与上游错误区分。

## 2. 客户端兼容
- 保持 `{"error": {"message", "type", ...}}` 结构，客户端可识别。

## 3. 日志安全边界
- `all_vendors_failed` 日志只记录 `statusCode`、`errorType`、`elapsedMs`、`bodyBytes`，不记录上游响应正文（保持现行安全边界）。
