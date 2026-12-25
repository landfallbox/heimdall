# Plan: issue-146 Error Handling Refactor

## 改动文件
1. **crates/heimdall-router/src/server.rs**
   - 新增纯函数 `aggregate_failure_status(failures: &[Value]) -> Option<u16>`：
     - 遍历 `failures` 中的每项，读取 `statusCode`（上游响应失败）或 `errorName`（网络/协议失败）。
     - 全部 `AbortError`/超时 → `Some(504)`。
     - 全部同一 `statusCode`（且无网络/协议失败混入）→ `Some(statusCode)`。
     - 其余情况 → `None`。
   - 新增函数 `build_all_vendor_error(request_id, failures, aggregate_status)` 生成错误响应体。
   - 修改 `handle_chat_completions` / `handle_responses` / `handle_embeddings` 三处全失败分支：用聚合状态码替代固定 `502`，文案根据失败类别生成（"All vendors timed out." 等）。
2. **crates/heimdall-router/src/server.rs 单元测试**（`#[cfg(test)] mod tests` 新增）
   - 全超时 → 504；全 429 → 429；混合 → None（保持 502）；单 401 → 401。
3. **crates/heimdall-router/tests/control.rs**
   - 保持现有行为测试，不破坏。

## 实现顺序
1. 实现 `aggregate_failure_status` + 单测。
2. 替换三处全失败返回逻辑。
3. `cargo test -p heimdall-router` 验证。

## 影响面
- 仅错误路径：成功路径、单 vendor 透传路径不变。
- 日志内容不变（不新增上游响应正文）。
