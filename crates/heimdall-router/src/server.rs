use crate::circuit_breaker::{CircuitPermission, VendorCircuitBreaker};
use bytes::Bytes;
use futures_util::StreamExt;
use heimdall_core::config::{js_string, js_truthy};
use heimdall_core::control::{HealthBody, RouterToMain};
use heimdall_core::inbox::{SessionStore, parse_hook_payload};
use heimdall_core::logger::Logger;
use heimdall_core::pricing::PricingState;
use heimdall_core::protocol::{
    ProtocolError, convert_request_body, convert_response_body, normalize_request_format,
};
use heimdall_core::proxy::resolve_proxy_url;
use heimdall_core::runtime_config::load_runtime_config_from_env;
use heimdall_core::usage::{UsageStore, estimate_usage_cost, normalize_usage};
use http::header::{AUTHORIZATION, CONTENT_TYPE};
use http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};
use tokio_stream::wrappers::ReceiverStream;
use uuid::Uuid;

const HOP_BY_HOP_HEADERS: [&str; 11] = [
    "connection",
    "content-encoding",
    "content-length",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "host",
];
const MAX_UPSTREAM_ERROR_BYTES: usize = 64 * 1024;
const RESTART_REQUIRED_FIELDS: [&str; 2] = ["router.host", "router.port"];
const CONFIG_WATCH_DEBOUNCE: Duration = Duration::from_millis(200);

pub type SharedState = Arc<AppState>;

#[derive(Clone)]
pub struct RuntimeState {
    pub config: Value,
    pub config_revision: String,
    pub restart_fields: Vec<String>,
    pub circuit_breaker: Arc<Mutex<VendorCircuitBreaker>>,
}

pub struct AppState {
    pub config_path: PathBuf,
    pub env: HashMap<String, String>,
    pub runtime: RwLock<RuntimeState>,
    pub pricing: Arc<RwLock<PricingState>>,
    pub logger: Logger,
    pub usage_store: UsageStore,
    pub inbox_store: SessionStore,
    pub control_tx: Option<mpsc::UnboundedSender<RouterToMain>>,
    pub instance_id: String,
    pub management_token: Option<String>,
    pub reload_lock: tokio::sync::Mutex<()>,
}

#[derive(Debug, Clone)]
pub struct ReloadOutcome {
    pub ok: bool,
    pub applied: bool,
    pub config_revision: String,
    pub restart_required: bool,
    pub restart_fields: Vec<String>,
    pub error: String,
}

fn json_map(entries: Vec<(&str, Value)>) -> Map<String, Value> {
    let mut map = Map::new();
    for (key, value) in entries {
        map.insert(key.to_owned(), value);
    }
    map
}

fn json_response(status: StatusCode, body: &Value) -> axum::response::Response {
    let bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    axum::response::Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json; charset=utf-8")
        .body(axum::body::Body::from(bytes))
        .unwrap_or_else(|_| axum::response::Response::new(axum::body::Body::empty()))
}

fn error_body(message: impl Into<String>, error_type: &str) -> Value {
    let mut error = Map::new();
    error.insert("message".into(), Value::String(message.into()));
    error.insert("type".into(), Value::String(error_type.into()));
    let mut root = Map::new();
    root.insert("error".into(), Value::Object(error));
    Value::Object(root)
}

fn request_path(uri: &http::Uri) -> String {
    let path = uri.path().trim_end_matches('/');
    if path.is_empty() {
        "/".to_owned()
    } else {
        path.to_owned()
    }
}

fn json_object(entries: Vec<(&str, Value)>) -> Value {
    Value::Object(json_map(entries))
}

fn is_authorized(state: &AppState, config: &Value, headers: &HeaderMap, path: &str) -> bool {
    if path == "/health"
        && let Some(token) = state.management_token.as_deref()
        && !token.is_empty()
        && headers
            .get("x-router-management-token")
            .and_then(|value| value.to_str().ok())
            == Some(token)
    {
        return true;
    }
    let expected_key = config
        .get("router")
        .and_then(|router| router.get("apiKey"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if expected_key.is_empty() {
        return true;
    }
    let expected = format!("Bearer {expected_key}");
    if headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        == Some(expected.as_str())
    {
        return true;
    }
    if path.starts_with("/v1/inbox")
        && headers
            .get("x-heimdall-token")
            .and_then(|value| value.to_str().ok())
            == Some(expected_key)
    {
        return true;
    }
    false
}

fn normalize_format_value(value: Option<&Value>) -> &'static str {
    normalize_request_format(value)
}

fn vendor_name(vendor: &Value) -> String {
    vendor
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned()
}

fn vendor_priority(vendor: &Value) -> i64 {
    vendor.get("priority").and_then(Value::as_i64).unwrap_or(0)
}

fn vendor_timeout_ms(vendor: &Value) -> u64 {
    vendor
        .get("timeoutMs")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| value as u64)
        .unwrap_or(30_000)
}

fn get_vendors_for_model(vendors: &[Value], requested_model: &str) -> Vec<Value> {
    let mut result = Vec::new();
    for vendor in vendors {
        let Some(models) = vendor.get("models").and_then(Value::as_array) else {
            continue;
        };
        let selected = models.iter().find(|model| {
            model.get("enabled") != Some(&Value::Bool(false))
                && model.get("id").and_then(Value::as_str) == Some(requested_model)
        });
        if let Some(selected) = selected {
            let mut runtime_vendor = vendor.clone();
            if let Some(map) = runtime_vendor.as_object_mut() {
                map.insert("selectedModel".into(), selected.clone());
            }
            result.push(runtime_vendor);
        }
    }
    result
}

fn selected_model(vendor: &Value) -> &Value {
    static NULL: Value = Value::Null;
    vendor.get("selectedModel").unwrap_or(&NULL)
}

fn build_upstream_url(vendor: &Value, request_format: &str) -> String {
    let base_url = vendor
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim_end_matches('/');
    if request_format == "custom" {
        return base_url.to_owned();
    }
    let configured = match request_format {
        "responses" => vendor.get("responsesPath").and_then(Value::as_str),
        "embeddings" => vendor.get("embeddingsPath").and_then(Value::as_str),
        _ => vendor.get("chatCompletionsPath").and_then(Value::as_str),
    };
    let path = configured
        .filter(|value| !value.is_empty())
        .unwrap_or(match request_format {
            "responses" => "/responses",
            "embeddings" => "/embeddings",
            _ => "/chat/completions",
        });
    if path.starts_with('/') {
        format!("{base_url}{path}")
    } else {
        format!("{base_url}/{path}")
    }
}

fn build_upstream_headers(vendor: &Value) -> HeaderMap {
    let mut headers = HeaderMap::new();
    let api_key = vendor.get("apiKey").and_then(Value::as_str).unwrap_or("");
    if !api_key.is_empty() {
        let header_name = vendor
            .get("apiKeyHeader")
            .and_then(Value::as_str)
            .unwrap_or("authorization");
        let value = if header_name == "authorization" {
            format!("Bearer {api_key}")
        } else {
            api_key.to_owned()
        };
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(header_name.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            headers.insert(name, value);
        }
    }
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers
}

fn build_http_client_for(target_url: &str) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().no_proxy();
    if let Some(proxy_url) = resolve_proxy_url(target_url, None) {
        let proxy = reqwest::Proxy::all(&proxy_url).map_err(|error| error.to_string())?;
        builder = builder.proxy(proxy);
    }
    builder.build().map_err(|error| error.to_string())
}

enum CallError {
    Protocol(ProtocolError),
    Network { message: String, timeout: bool },
}

async fn call_vendor(
    vendor: &Value,
    request_body: &Value,
    inbound_format: &str,
    timeout_ms: u64,
    logger: &Logger,
) -> Result<(reqwest::Response, String), CallError> {
    let upstream_format = normalize_format_value(vendor.get("requestFormat")).to_owned();
    let model = selected_model(vendor);
    let model_id = model.get("id").and_then(Value::as_str).unwrap_or("");
    let mut converted = convert_request_body(
        request_body,
        Some(&Value::String(inbound_format.to_owned())),
        Some(&Value::String(upstream_format.clone())),
        model_id,
    )
    .map_err(CallError::Protocol)?;

    if model.get("enableThinking") == Some(&Value::Bool(true))
        && upstream_format == "chat-completions"
    {
        let mut kwargs = converted
            .get("chat_template_kwargs")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        kwargs.insert("enable_thinking".into(), Value::Bool(true));
        if let Some(object) = converted.as_object_mut() {
            object.insert("chat_template_kwargs".into(), Value::Object(kwargs));
        }
    }

    let url = build_upstream_url(vendor, &upstream_format);
    logger.debug(
        "upstream_request",
        Some(&json_map(vec![
            ("vendor", Value::String(vendor_name(vendor))),
            ("url", Value::String(url.clone())),
            ("body", converted.clone()),
        ])),
    );

    let client = build_http_client_for(&url).map_err(|message| CallError::Network {
        message,
        timeout: false,
    })?;
    let headers = build_upstream_headers(vendor);
    let request = client.post(&url).headers(headers).json(&converted);
    let response =
        match tokio::time::timeout(Duration::from_millis(timeout_ms), request.send()).await {
            Ok(Ok(response)) => response,
            Ok(Err(error)) => {
                let timeout = error.is_timeout();
                return Err(CallError::Network {
                    message: error.to_string(),
                    timeout,
                });
            }
            Err(_) => {
                return Err(CallError::Network {
                    message: "This operation was aborted".into(),
                    timeout: true,
                });
            }
        };
    Ok((response, upstream_format))
}

fn should_fallback(status: StatusCode, config: &Value) -> bool {
    if status.as_u16() >= 500 {
        return true;
    }
    config
        .get("router")
        .and_then(|router| router.get("fallbackStatusCodes"))
        .and_then(Value::as_array)
        .is_some_and(|codes| {
            codes
                .iter()
                .any(|code| code.as_i64() == Some(status.as_u16() as i64))
        })
}

fn copy_upstream_headers(upstream: &reqwest::Response) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (name, value) in upstream.headers() {
        let lower = name.as_str().to_lowercase();
        if HOP_BY_HOP_HEADERS.contains(&lower.as_str()) {
            continue;
        }
        headers.append(name.clone(), value.clone());
    }
    headers
}

fn aggregate_failure_status(failures: &[Value]) -> Option<u16> {
    if failures.is_empty() {
        return None;
    }
    let mut status: Option<u16> = None;
    for failure in failures {
        let Some(code) = failure
            .get("statusCode")
            .and_then(Value::as_u64)
            .and_then(|code| u16::try_from(code).ok())
        else {
            return None;
        };
        match status {
            None => status = Some(code),
            Some(existing) if existing == code => {}
            Some(_) => return None,
        }
    }
    status
}

fn all_failures_timed_out(failures: &[Value]) -> bool {
    !failures.is_empty()
        && failures.iter().all(|failure| {
            failure.get("errorName").and_then(Value::as_str) == Some("AbortError")
                || failure.get("errorType").and_then(Value::as_str) == Some("timeout")
        })
}

fn all_vendors_error_response(
    request_id: String,
    failures: Vec<Value>,
) -> axum::response::Response {
    let (status, message, error_type) = if all_failures_timed_out(&failures) {
        (
            StatusCode::GATEWAY_TIMEOUT,
            "All configured vendors timed out before a response could be returned.",
            "router_error",
        )
    } else if let Some(code) = aggregate_failure_status(&failures) {
        let status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY);
        let error_type = failures[0]
            .get("errorType")
            .and_then(Value::as_str)
            .unwrap_or("router_error");
        (
            status,
            "All configured vendors failed with the same upstream status code.",
            error_type,
        )
    } else {
        (
            StatusCode::BAD_GATEWAY,
            "All configured vendors failed before a response could be returned.",
            "router_error",
        )
    };
    let error = json_map(vec![
        ("message", Value::String(message.into())),
        ("type", Value::String(error_type.into())),
        ("request_id", Value::String(request_id)),
        ("failures", Value::Array(failures)),
    ]);
    json_response(status, &json_object(vec![("error", Value::Object(error))]))
}

fn summarize_upstream_error(body: &str) -> (String, usize) {
    let text = body.trim();
    let mut error_type = "upstream_error".to_owned();
    match serde_json::from_str::<Value>(text) {
        Ok(parsed) => {
            if let Some(error_type_value) = parsed
                .get("error")
                .and_then(|error| error.get("type"))
                .filter(|value| js_truthy(value))
            {
                error_type = js_string(error_type_value);
            } else if let Some(code) = parsed
                .get("error")
                .and_then(|error| error.get("code"))
                .filter(|value| js_truthy(value))
            {
                error_type = js_string(code);
            }
        }
        Err(_) => {
            error_type = if text.is_empty() {
                "upstream_empty_error".to_owned()
            } else {
                "upstream_text_error".to_owned()
            };
        }
    }
    (error_type, text.len())
}

async fn read_bounded_text(response: reqwest::Response) -> String {
    let mut stream = response.bytes_stream();
    let mut buffer: Vec<u8> = Vec::new();
    let mut total = 0usize;
    while let Some(item) = stream.next().await {
        let Ok(chunk) = item else {
            break;
        };
        total += chunk.len();
        if total <= MAX_UPSTREAM_ERROR_BYTES {
            buffer.extend_from_slice(&chunk);
        } else {
            break;
        }
    }
    String::from_utf8_lossy(&buffer).into_owned()
}

struct SseTracker {
    format: String,
    logger: Logger,
    pending: Vec<u8>,
    sse_chunk_count: u32,
    saw_finish: bool,
    finish_known: bool,
    usage: Option<Value>,
}

impl SseTracker {
    fn new(format: &str, logger: Logger) -> Self {
        Self {
            format: format.to_owned(),
            logger,
            pending: Vec::new(),
            sse_chunk_count: 0,
            saw_finish: false,
            finish_known: format == "chat-completions" || format == "responses",
            usage: None,
        }
    }

    fn inspect_bytes(&mut self, bytes: &[u8]) {
        self.pending.extend_from_slice(bytes);
        while let Some(index) = self.pending.iter().position(|byte| *byte == b'\n') {
            let mut line: Vec<u8> = self.pending.drain(..=index).collect();
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            self.process_line(&String::from_utf8_lossy(&line));
        }
    }

    fn finish(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        let line = std::mem::take(&mut self.pending);
        let text = String::from_utf8_lossy(&line);
        let trimmed = text.strip_suffix('\r').unwrap_or(&text);
        self.process_line(trimmed);
    }

    fn process_line(&mut self, line: &str) {
        let payload = line.strip_prefix("data:").map(str::trim).unwrap_or("");
        if payload == "[DONE]" {
            self.saw_finish = true;
            return;
        }
        if payload.is_empty() {
            return;
        }
        let Ok(event) = serde_json::from_str::<Value>(payload) else {
            return;
        };
        if self.sse_chunk_count < 5 {
            self.sse_chunk_count += 1;
            self.logger.debug(
                "upstream_sse_chunk",
                Some(&json_map(vec![
                    ("index", Value::Number(self.sse_chunk_count.into())),
                    ("payload", Value::String(payload.to_owned())),
                ])),
            );
        }
        if self.format == "chat-completions"
            && event
                .get("choices")
                .and_then(Value::as_array)
                .is_some_and(|choices| {
                    choices.iter().any(|choice| {
                        choice
                            .get("finish_reason")
                            .is_some_and(|reason| !reason.is_null())
                    })
                })
        {
            self.saw_finish = true;
        }
        if self.format == "responses"
            && event.get("type").and_then(Value::as_str) == Some("response.completed")
        {
            self.saw_finish = true;
        }
        let usage = normalize_usage(&event, &self.format).or_else(|| {
            event
                .get("response")
                .and_then(|response| normalize_usage(response, &self.format))
        });
        if let Some(usage) = usage {
            self.usage = Some(usage);
        }
    }
}

fn usage_record_event(
    state: &AppState,
    context: &UsageContext,
    usage: Option<&Value>,
    custom_pricing: Option<&Value>,
) {
    let pricing = state.pricing.read().ok().and_then(|pricing_state| {
        pricing_state.resolve_model_pricing(&context.model, custom_pricing, chrono::Utc::now())
    });
    let cost = estimate_usage_cost(usage, pricing.as_ref());
    let event = json_map(vec![
        ("requestId", Value::String(context.request_id.clone())),
        ("vendor", Value::String(context.vendor.clone())),
        ("model", Value::String(context.model.clone())),
        ("format", Value::String(context.format.clone())),
        ("stream", Value::Bool(context.stream)),
        ("usage", usage.cloned().unwrap_or(Value::Null)),
        ("cost", cost.clone().unwrap_or(Value::Null)),
    ]);
    if let Err(error) = state.usage_store.record(&Value::Object(event.clone())) {
        let mut data = Map::new();
        data.insert(
            "requestId".into(),
            Value::String(context.request_id.clone()),
        );
        data.insert("errorName".into(), Value::String("Error".into()));
        data.insert("errorMessage".into(), Value::String(error));
        state.logger.error("usage_write_failed", Some(&data));
        return;
    }
    let mut data = Map::new();
    data.insert(
        "requestId".into(),
        Value::String(context.request_id.clone()),
    );
    data.insert("vendor".into(), Value::String(context.vendor.clone()));
    data.insert("model".into(), Value::String(context.model.clone()));
    data.insert("stream".into(), Value::Bool(context.stream));
    data.insert("usageKnown".into(), Value::Bool(usage.is_some()));
    if let Some(usage) = usage
        && let Some(total) = usage.get("totalTokens")
    {
        data.insert("totalTokens".into(), total.clone());
    }
    if let Some(cost) = &cost {
        if let Some(amount) = cost.get("amount") {
            data.insert("costAmount".into(), amount.clone());
        }
        if let Some(currency) = cost.get("currency") {
            data.insert("costCurrency".into(), currency.clone());
        }
    }
    if let Some(pricing) = &pricing
        && let Some(source) = pricing.get("source")
    {
        data.insert("pricingSource".into(), source.clone());
    }
    state.logger.info("usage_recorded", Some(&data));
}

#[derive(Clone)]
struct UsageContext {
    request_id: String,
    vendor: String,
    model: String,
    format: String,
    stream: bool,
}

fn record_circuit_failure(
    breaker: &Arc<Mutex<VendorCircuitBreaker>>,
    permission: &CircuitPermission,
    logger: &Logger,
    context: Map<String, Value>,
) {
    let Ok(mut breaker) = breaker.lock() else {
        return;
    };
    let (opened, _, duration_ms, ejection_count, retry_at) = breaker.record_failure(permission);
    if opened {
        let mut data = context;
        if let Some(duration_ms) = duration_ms {
            data.insert(
                "durationMs".into(),
                Value::Number((duration_ms as u64).into()),
            );
        }
        if let Some(ejection_count) = ejection_count {
            data.insert("ejectionCount".into(), Value::Number(ejection_count.into()));
        }
        if let Some(retry_at) = retry_at {
            data.insert("retryAt".into(), Value::String(retry_at));
        }
        logger.warn("vendor_circuit_opened", Some(&data));
    }
}

fn record_circuit_success(
    breaker: &Arc<Mutex<VendorCircuitBreaker>>,
    permission: &CircuitPermission,
    logger: &Logger,
    context: Map<String, Value>,
) {
    let Ok(mut breaker) = breaker.lock() else {
        return;
    };
    let (closed, ejection_count) = breaker.record_success(permission);
    if closed {
        let mut data = context;
        if let Some(ejection_count) = ejection_count {
            data.insert("ejectionCount".into(), Value::Number(ejection_count.into()));
        }
        logger.info("vendor_circuit_closed", Some(&data));
    }
}

fn release_circuit(breaker: &Arc<Mutex<VendorCircuitBreaker>>, permission: &CircuitPermission) {
    if let Ok(mut breaker) = breaker.lock() {
        breaker.release(permission);
    }
}

fn failure_map(fields: Vec<(&str, Value)>) -> Map<String, Value> {
    let mut map = Map::new();
    for (key, value) in fields {
        if !value.is_null() {
            map.insert(key.to_owned(), value);
        }
    }
    map
}

fn response_with_body(
    status: StatusCode,
    headers: HeaderMap,
    body: axum::body::Body,
) -> axum::response::Response {
    let mut builder = axum::response::Response::builder().status(status);
    if let Some(headers_map) = builder.headers_mut() {
        for (name, value) in &headers {
            headers_map.append(name.clone(), value.clone());
        }
    }
    builder
        .body(body)
        .unwrap_or_else(|_| axum::response::Response::new(axum::body::Body::empty()))
}

fn text_response(
    status: StatusCode,
    headers: HeaderMap,
    body: impl Into<axum::body::Body>,
) -> axum::response::Response {
    response_with_body(status, headers, body.into())
}

async fn handle_health(state: &AppState, snapshot: &RuntimeState) -> axum::response::Response {
    let config = &snapshot.config;
    let vendors = config
        .get("vendors")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut vendor_values = Vec::new();
    let breaker_guard = snapshot.circuit_breaker.lock().ok();
    for vendor in &vendors {
        let name = vendor_name(vendor);
        let priority = vendor_priority(vendor);
        let models = vendor
            .get("models")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .iter()
            .map(|model| {
                let id = model
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let circuit = breaker_guard
                    .as_ref()
                    .map(|breaker| breaker.snapshot(vendor, &id).to_json())
                    .unwrap_or(Value::Null);
                let mut map = Map::new();
                map.insert("id".into(), Value::String(id));
                map.insert(
                    "enabled".into(),
                    Value::Bool(model.get("enabled") != Some(&Value::Bool(false))),
                );
                map.insert("circuit".into(), circuit);
                Value::Object(map)
            })
            .collect::<Vec<_>>();
        let mut map = Map::new();
        map.insert("name".into(), Value::String(name));
        map.insert("priority".into(), Value::Number(priority.into()));
        map.insert("models".into(), Value::Array(models));
        map.insert(
            "enabled".into(),
            Value::Bool(vendor.get("enabled") != Some(&Value::Bool(false))),
        );
        vendor_values.push(Value::Object(map));
    }
    let body = HealthBody {
        ok: true,
        instance_id: state.instance_id.clone(),
        config_revision: snapshot.config_revision.clone(),
        restart_required: !snapshot.restart_fields.is_empty(),
        restart_fields: snapshot.restart_fields.clone(),
        vendor_count: vendors.len() as u32,
        vendors: vendor_values,
    };
    let value = serde_json::to_value(&body).unwrap_or(Value::Null);
    json_response(StatusCode::OK, &value)
}

fn handle_models(config: &Value) -> axum::response::Response {
    let mut ids: Vec<String> = Vec::new();
    if let Some(vendors) = config.get("vendors").and_then(Value::as_array) {
        for vendor in vendors {
            if let Some(models) = vendor.get("models").and_then(Value::as_array) {
                for model in models {
                    if model.get("enabled") == Some(&Value::Bool(false)) {
                        continue;
                    }
                    if let Some(id) = model.get("id").and_then(Value::as_str)
                        && !ids.iter().any(|existing| existing == id)
                    {
                        ids.push(id.to_owned());
                    }
                }
            }
        }
    }
    let data: Vec<Value> = ids
        .into_iter()
        .map(|id| {
            json_map(vec![
                ("id", Value::String(id)),
                ("object", Value::String("model".into())),
                ("owned_by", Value::String("heimdall".into())),
            ])
            .into()
        })
        .collect();
    json_response(
        StatusCode::OK,
        &json_object(vec![
            ("object", Value::String("list".into())),
            ("data", Value::Array(data)),
        ]),
    )
}

fn log_json(logger: &Logger, level: &str, event: &str, data: Map<String, Value>) {
    match level {
        "debug" => logger.debug(event, Some(&data)),
        "warn" => logger.warn(event, Some(&data)),
        "error" => logger.error(event, Some(&data)),
        _ => logger.info(event, Some(&data)),
    }
}

async fn handle_generation(
    state: SharedState,
    snapshot: RuntimeState,
    req: axum::extract::Request,
    inbound_format: &'static str,
) -> axum::response::Response {
    let config = snapshot.config.clone();
    let max_body = config
        .get("router")
        .and_then(|router| router.get("maxBodyBytes"))
        .and_then(Value::as_u64)
        .unwrap_or(50 * 1024 * 1024) as usize;
    let body_bytes = match axum::body::to_bytes(req.into_body(), max_body).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                &error_body(
                    format!("Request body exceeds maxBodyBytes ({max_body})."),
                    "router_error",
                ),
            );
        }
    };
    let request_body: Value = if body_bytes.is_empty() {
        Value::Object(Map::new())
    } else {
        match serde_json::from_slice(&body_bytes) {
            Ok(value) => value,
            Err(error) => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &error_body(error.to_string(), "router_error"),
                );
            }
        }
    };
    let request_id = Uuid::new_v4().to_string();
    let started_at = Instant::now();
    log_json(
        &state.logger,
        "debug",
        "inbound_request",
        json_map(vec![
            ("requestId", Value::String(request_id.clone())),
            ("body", request_body.clone()),
        ]),
    );

    let requested_model = match request_body.get("model") {
        Some(value) if !value.is_null() => js_string(value).trim().to_owned(),
        _ => String::new(),
    };
    if requested_model.is_empty() {
        let mut error = Map::new();
        error.insert(
            "message".into(),
            Value::String("Missing required parameter: model.".into()),
        );
        error.insert("type".into(), Value::String("invalid_request_error".into()));
        error.insert("param".into(), Value::String("model".into()));
        return json_response(
            StatusCode::BAD_REQUEST,
            &json_object(vec![("error", Value::Object(error))]),
        );
    }

    let vendors = config
        .get("vendors")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let matched = get_vendors_for_model(&vendors, &requested_model);
    if matched.is_empty() {
        let mut error = Map::new();
        error.insert(
            "message".into(),
            Value::String(format!(
                "No enabled vendor supports model: {requested_model}"
            )),
        );
        error.insert("type".into(), Value::String("model_not_found".into()));
        error.insert("model".into(), Value::String(requested_model.clone()));
        return json_response(
            StatusCode::NOT_FOUND,
            &json_object(vec![("error", Value::Object(error))]),
        );
    }

    let candidates = match snapshot.circuit_breaker.lock() {
        Ok(breaker) => breaker.candidates(&matched, &requested_model),
        Err(_) => Vec::new(),
    };
    let mut failures: Vec<Value> = Vec::new();
    for candidate in candidates {
        let vendor = candidate.vendor;
        let forced = candidate.forced;
        let permission = match snapshot.circuit_breaker.lock() {
            Ok(mut breaker) => breaker.acquire(&vendor, &requested_model, forced),
            Err(_) => None,
        };
        let Some(permission) = permission else {
            continue;
        };
        let vendor_started = Instant::now();
        let name = vendor_name(&vendor);
        let timeout_ms = vendor_timeout_ms(&vendor);
        let upstream_format_hint = normalize_format_value(vendor.get("requestFormat")).to_owned();
        log_json(
            &state.logger,
            "info",
            "vendor_request_started",
            json_map(vec![
                ("requestId", Value::String(request_id.clone())),
                ("vendor", Value::String(name.clone())),
                ("model", Value::String(requested_model.clone())),
                ("inboundFormat", Value::String(inbound_format.into())),
                ("upstreamFormat", Value::String(upstream_format_hint)),
                (
                    "stream",
                    Value::Bool(request_body.get("stream") == Some(&Value::Bool(true))),
                ),
                ("circuitProbe", Value::Bool(permission.probe)),
                ("circuitForcedProbe", Value::Bool(permission.forced)),
            ]),
        );

        let call_result = call_vendor(
            &vendor,
            &request_body,
            inbound_format,
            timeout_ms,
            &state.logger,
        )
        .await;
        let elapsed_ms = vendor_started.elapsed().as_millis() as u64;
        let (upstream, upstream_format) = match call_result {
            Ok(value) => value,
            Err(CallError::Protocol(error)) => {
                let failure = failure_map(vec![
                    ("vendor", Value::String(name.clone())),
                    ("elapsedMs", Value::Number(elapsed_ms.into())),
                    ("errorName", Value::String("Error".into())),
                    ("errorMessage", Value::String(error.message.clone())),
                    ("errorType", Value::String(error.error_type.clone())),
                    ("protocolFailure", Value::Bool(true)),
                ]);
                failures.push(Value::Object(failure.clone()));
                let mut log_data = Map::new();
                log_data.insert("requestId".into(), Value::String(request_id.clone()));
                for (key, value) in &failure {
                    log_data.insert(key.clone(), value.clone());
                }
                state
                    .logger
                    .warn("vendor_request_failed_error", Some(&log_data));
                release_circuit(&snapshot.circuit_breaker, &permission);
                continue;
            }
            Err(CallError::Network { message, timeout }) => {
                let error_name = if timeout { "AbortError" } else { "FetchError" };
                let failure = failure_map(vec![
                    ("vendor", Value::String(name.clone())),
                    ("elapsedMs", Value::Number(elapsed_ms.into())),
                    ("errorName", Value::String(error_name.into())),
                    ("errorMessage", Value::String(message)),
                ]);
                failures.push(Value::Object(failure.clone()));
                let mut log_data = Map::new();
                log_data.insert("requestId".into(), Value::String(request_id.clone()));
                for (key, value) in &failure {
                    log_data.insert(key.clone(), value.clone());
                }
                state
                    .logger
                    .warn("vendor_request_failed_error", Some(&log_data));
                record_circuit_failure(
                    &snapshot.circuit_breaker,
                    &permission,
                    &state.logger,
                    json_map(vec![
                        ("requestId", Value::String(request_id.clone())),
                        ("vendor", Value::String(name.clone())),
                        ("model", Value::String(requested_model.clone())),
                        (
                            "reason",
                            Value::String(if timeout { "timeout" } else { "network_error" }.into()),
                        ),
                    ]),
                );
                continue;
            }
        };

        let status = upstream.status();
        if !status.is_success() {
            let non_ok_content_type = upstream
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .unwrap_or("application/json; charset=utf-8")
                .to_owned();
            let error_text = read_bounded_text(upstream).await;
            let (error_type, body_bytes_count) = summarize_upstream_error(&error_text);
            let failure = failure_map(vec![
                ("vendor", Value::String(name.clone())),
                ("elapsedMs", Value::Number(elapsed_ms.into())),
                ("statusCode", Value::Number(status.as_u16().into())),
                ("errorType", Value::String(error_type)),
                ("bodyBytes", Value::Number(body_bytes_count.into())),
            ]);
            failures.push(Value::Object(failure.clone()));
            let mut log_data = Map::new();
            log_data.insert("requestId".into(), Value::String(request_id.clone()));
            for (key, value) in &failure {
                log_data.insert(key.clone(), value.clone());
            }
            state
                .logger
                .warn("vendor_request_failed_status", Some(&log_data));

            if should_fallback(status, &config) {
                record_circuit_failure(
                    &snapshot.circuit_breaker,
                    &permission,
                    &state.logger,
                    json_map(vec![
                        ("requestId", Value::String(request_id.clone())),
                        ("vendor", Value::String(name.clone())),
                        ("model", Value::String(requested_model.clone())),
                        ("reason", Value::String(format!("http_{}", status.as_u16()))),
                    ]),
                );
                continue;
            }
            record_circuit_success(
                &snapshot.circuit_breaker,
                &permission,
                &state.logger,
                json_map(vec![
                    ("requestId", Value::String(request_id.clone())),
                    ("vendor", Value::String(name.clone())),
                    ("model", Value::String(requested_model.clone())),
                ]),
            );
            let mut headers = HeaderMap::new();
            if let Ok(value) = HeaderValue::from_str(&non_ok_content_type) {
                headers.insert(CONTENT_TYPE, value);
            }
            if let Ok(value) = HeaderValue::from_str(&name) {
                headers.insert("x-router-vendor", value);
            }
            return text_response(status, headers, error_text);
        }

        log_json(
            &state.logger,
            "info",
            "vendor_request_selected",
            json_map(vec![
                ("requestId", Value::String(request_id.clone())),
                ("vendor", Value::String(name.clone())),
                ("model", Value::String(requested_model.clone())),
                ("statusCode", Value::Number(status.as_u16().into())),
                ("elapsedMs", Value::Number(elapsed_ms.into())),
                (
                    "totalElapsedMs",
                    Value::Number((started_at.elapsed().as_millis() as u64).into()),
                ),
            ]),
        );
        record_circuit_success(
            &snapshot.circuit_breaker,
            &permission,
            &state.logger,
            json_map(vec![
                ("requestId", Value::String(request_id.clone())),
                ("vendor", Value::String(name.clone())),
                ("model", Value::String(requested_model.clone())),
            ]),
        );
        let request_is_stream = request_body.get("stream") == Some(&Value::Bool(true));
        let upstream_content_type = upstream
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let response_is_stream = upstream_format == inbound_format
            && (request_is_stream || upstream_content_type.contains("text/event-stream"));
        let usage_context = UsageContext {
            request_id: request_id.clone(),
            vendor: name.clone(),
            model: requested_model.clone(),
            format: upstream_format.clone(),
            stream: response_is_stream,
        };
        let model_pricing = selected_model(&vendor).get("pricing");

        if response_is_stream {
            let mut headers = copy_upstream_headers(&upstream);
            if let Ok(value) = HeaderValue::from_str(&name) {
                headers.insert("x-router-vendor", value);
            }
            let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(16);
            let stream_state = state.clone();
            let stream_context = usage_context.clone();
            let stream_logger = state.logger.clone();
            let custom_pricing = model_pricing.cloned();
            tokio::spawn(async move {
                let mut stream = upstream.bytes_stream();
                let mut tracker = SseTracker::new(&stream_context.format, stream_logger.clone());
                let mut disconnected = false;
                let mut stream_error = false;
                while let Some(item) = stream.next().await {
                    match item {
                        Ok(chunk) => {
                            tracker.inspect_bytes(&chunk);
                            if tx.send(Ok(chunk)).await.is_err() {
                                disconnected = true;
                                break;
                            }
                        }
                        Err(error) => {
                            stream_error = true;
                            let _ = tx.send(Err(std::io::Error::other(error.to_string()))).await;
                            break;
                        }
                    }
                }
                if disconnected || stream_error {
                    return;
                }
                tracker.finish();
                if tracker.finish_known && !tracker.saw_finish {
                    log_json(
                        &stream_logger,
                        "warn",
                        "stream_completed_without_finish",
                        json_map(vec![
                            (
                                "requestId",
                                Value::String(stream_context.request_id.clone()),
                            ),
                            ("vendor", Value::String(stream_context.vendor.clone())),
                            ("model", Value::String(stream_context.model.clone())),
                            ("format", Value::String(stream_context.format.clone())),
                            (
                                "elapsedMs",
                                Value::Number((started_at.elapsed().as_millis() as u64).into()),
                            ),
                            (
                                "sseChunkCount",
                                Value::Number(tracker.sse_chunk_count.into()),
                            ),
                            ("usageKnown", Value::Bool(tracker.usage.is_some())),
                        ]),
                    );
                }
                usage_record_event(
                    &stream_state,
                    &stream_context,
                    tracker.usage.as_ref(),
                    custom_pricing.as_ref(),
                );
            });
            return response_with_body(
                status,
                headers,
                axum::body::Body::from_stream(ReceiverStream::new(rx)),
            );
        }

        let upstream_headers = copy_upstream_headers(&upstream);
        let bytes = match upstream.bytes().await {
            Ok(bytes) => bytes,
            Err(error) => {
                let message = error.to_string();
                let failure = failure_map(vec![
                    ("vendor", Value::String(name.clone())),
                    ("elapsedMs", Value::Number(elapsed_ms.into())),
                    ("errorName", Value::String("FetchError".into())),
                    ("errorMessage", Value::String(message)),
                ]);
                failures.push(Value::Object(failure.clone()));
                let mut log_data = Map::new();
                log_data.insert("requestId".into(), Value::String(request_id.clone()));
                for (key, value) in &failure {
                    log_data.insert(key.clone(), value.clone());
                }
                state
                    .logger
                    .warn("vendor_request_failed_error", Some(&log_data));
                record_circuit_failure(
                    &snapshot.circuit_breaker,
                    &permission,
                    &state.logger,
                    json_map(vec![
                        ("requestId", Value::String(request_id.clone())),
                        ("vendor", Value::String(name.clone())),
                        ("model", Value::String(requested_model.clone())),
                        ("reason", Value::String("network_error".into())),
                    ]),
                );
                continue;
            }
        };
        let upstream_text = String::from_utf8_lossy(&bytes).into_owned();
        let parsed = serde_json::from_str::<Value>(&upstream_text).ok();
        if parsed.is_none() && upstream_format != inbound_format {
            let failure = failure_map(vec![
                ("vendor", Value::String(name.clone())),
                ("elapsedMs", Value::Number(elapsed_ms.into())),
                ("errorName", Value::String("SyntaxError".into())),
                (
                    "errorMessage",
                    Value::String("Unexpected token in upstream JSON response".into()),
                ),
            ]);
            failures.push(Value::Object(failure.clone()));
            let mut log_data = Map::new();
            log_data.insert("requestId".into(), Value::String(request_id.clone()));
            for (key, value) in &failure {
                log_data.insert(key.clone(), value.clone());
            }
            state
                .logger
                .warn("vendor_request_failed_error", Some(&log_data));
            record_circuit_failure(
                &snapshot.circuit_breaker,
                &permission,
                &state.logger,
                json_map(vec![
                    ("requestId", Value::String(request_id.clone())),
                    ("vendor", Value::String(name.clone())),
                    ("model", Value::String(requested_model.clone())),
                    ("reason", Value::String("network_error".into())),
                ]),
            );
            continue;
        }
        let upstream_body = parsed.unwrap_or(Value::Null);
        let usage = normalize_usage(&upstream_body, &upstream_format);
        if upstream_format == inbound_format {
            let mut headers = upstream_headers.clone();
            if let Ok(value) = HeaderValue::from_str(&name) {
                headers.insert("x-router-vendor", value);
            }
            usage_record_event(&state, &usage_context, usage.as_ref(), model_pricing);
            return text_response(status, headers, upstream_text);
        }
        match convert_response_body(
            &upstream_body,
            Some(&Value::String(upstream_format.clone())),
            Some(&Value::String(inbound_format.to_owned())),
        ) {
            Ok(converted) => {
                usage_record_event(&state, &usage_context, usage.as_ref(), model_pricing);
                let mut headers = HeaderMap::new();
                headers.insert(
                    CONTENT_TYPE,
                    HeaderValue::from_static("application/json; charset=utf-8"),
                );
                if let Ok(value) = HeaderValue::from_str(&name) {
                    headers.insert("x-router-vendor", value);
                }
                let json = serde_json::to_string(&converted).unwrap_or_default();
                return text_response(status, headers, json);
            }
            Err(error) => {
                let failure = failure_map(vec![
                    ("vendor", Value::String(name.clone())),
                    ("elapsedMs", Value::Number(elapsed_ms.into())),
                    ("errorName", Value::String("Error".into())),
                    ("errorMessage", Value::String(error.message.clone())),
                    ("errorType", Value::String(error.error_type.clone())),
                    ("protocolFailure", Value::Bool(true)),
                ]);
                failures.push(Value::Object(failure.clone()));
                let mut log_data = Map::new();
                log_data.insert("requestId".into(), Value::String(request_id.clone()));
                for (key, value) in &failure {
                    log_data.insert(key.clone(), value.clone());
                }
                state
                    .logger
                    .warn("vendor_request_failed_error", Some(&log_data));
                release_circuit(&snapshot.circuit_breaker, &permission);
                continue;
            }
        }
    }

    log_json(
        &state.logger,
        "error",
        "all_vendors_failed",
        json_map(vec![
            ("requestId", Value::String(request_id.clone())),
            (
                "totalElapsedMs",
                Value::Number((started_at.elapsed().as_millis() as u64).into()),
            ),
            ("failures", Value::Array(failures.clone())),
        ]),
    );

    let protocol_failures: Vec<&Value> = failures
        .iter()
        .filter(|failure| failure.get("protocolFailure") == Some(&Value::Bool(true)))
        .collect();
    if !protocol_failures.is_empty() && protocol_failures.len() == failures.len() {
        let first = protocol_failures[0];
        let mut error = Map::new();
        error.insert(
            "message".into(),
            first
                .get("errorMessage")
                .cloned()
                .unwrap_or(Value::String(String::new())),
        );
        error.insert(
            "type".into(),
            first
                .get("errorType")
                .cloned()
                .unwrap_or(Value::String("router_error".into())),
        );
        return json_response(
            StatusCode::BAD_REQUEST,
            &json_object(vec![("error", Value::Object(error))]),
        );
    }

    all_vendors_error_response(request_id, failures)
}

const MAX_INBOX_EVENT_BYTES: usize = 256 * 1024;

fn decode_url_component(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = &input[i + 1..i + 3];
                if let Ok(value) = u8::from_str_radix(hex, 16) {
                    out.push(value);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn query_param(query: Option<&str>, name: &str) -> Option<String> {
    let query = query?;
    for pair in query.split('&') {
        if let Some((key, value)) = pair.split_once('=')
            && key == name
        {
            return Some(decode_url_component(value));
        }
    }
    None
}

fn emit_inbox_updated(state: &AppState) {
    if let Some(tx) = &state.control_tx {
        let _ = tx.send(RouterToMain::InboxUpdated);
    }
}

async fn handle_inbox_event(
    state: SharedState,
    req: axum::extract::Request,
) -> axum::response::Response {
    let source_hint = query_param(req.uri().query(), "source").unwrap_or_default();
    let body_bytes = match axum::body::to_bytes(req.into_body(), MAX_INBOX_EVENT_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                &error_body("Inbox event body is too large.", "invalid_request_error"),
            );
        }
    };
    let raw_json = String::from_utf8_lossy(&body_bytes);
    let event = parse_hook_payload(&raw_json, &source_hint);
    match state.inbox_store.upsert(event) {
        Ok(item) => {
            emit_inbox_updated(&state);
            let item_value = serde_json::to_value(item).unwrap_or(Value::Null);
            json_response(
                StatusCode::OK,
                &json_object(vec![("ok", Value::Bool(true)), ("item", item_value)]),
            )
        }
        Err(error) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &error_body(error, "router_error"),
        ),
    }
}

fn handle_inbox_list(state: &AppState) -> axum::response::Response {
    let items = serde_json::to_value(state.inbox_store.list()).unwrap_or(Value::Array(vec![]));
    json_response(
        StatusCode::OK,
        &json_object(vec![("ok", Value::Bool(true)), ("items", items)]),
    )
}

fn handle_inbox_delete_one(state: &AppState, raw_id: &str) -> axum::response::Response {
    let id = decode_url_component(raw_id);
    if id.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            &error_body("Inbox session id is required.", "invalid_request_error"),
        );
    }
    match state.inbox_store.remove(&id) {
        Ok(removed) => {
            let was_removed = removed.is_some();
            if was_removed {
                emit_inbox_updated(state);
            }
            json_response(
                StatusCode::OK,
                &json_object(vec![
                    ("ok", Value::Bool(true)),
                    ("removed", Value::Bool(was_removed)),
                ]),
            )
        }
        Err(error) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &error_body(error, "router_error"),
        ),
    }
}

fn handle_inbox_clear(state: &AppState) -> axum::response::Response {
    match state.inbox_store.clear() {
        Ok(()) => {
            emit_inbox_updated(state);
            json_response(
                StatusCode::OK,
                &json_object(vec![("ok", Value::Bool(true))]),
            )
        }
        Err(error) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &error_body(error, "router_error"),
        ),
    }
}

pub async fn handle_request(
    axum::extract::State(state): axum::extract::State<SharedState>,
    req: axum::extract::Request,
) -> axum::response::Response {
    let method = req.method().clone();
    let path = request_path(req.uri());
    let snapshot = match state.runtime.read() {
        Ok(runtime) => runtime.clone(),
        Err(_) => {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                &error_body("Router state is unavailable.", "router_error"),
            );
        }
    };
    if !is_authorized(&state, &snapshot.config, req.headers(), &path) {
        return json_response(
            StatusCode::UNAUTHORIZED,
            &error_body("Invalid router API key.", "authentication_error"),
        );
    }

    if method == Method::GET && path == "/health" {
        return handle_health(&state, &snapshot).await;
    }
    if method == Method::GET && path == "/v1/models" {
        return handle_models(&snapshot.config);
    }
    if method == Method::POST && path == "/v1/inbox/event" {
        return handle_inbox_event(state, req).await;
    }
    if method == Method::GET && path == "/v1/inbox/sessions" {
        return handle_inbox_list(&state);
    }
    if method == Method::DELETE && path == "/v1/inbox/sessions" {
        return handle_inbox_clear(&state);
    }
    if method == Method::DELETE
        && let Some(id) = path.strip_prefix("/v1/inbox/sessions/")
    {
        return handle_inbox_delete_one(&state, id);
    }
    if method == Method::POST {
        let inbound = match path.as_str() {
            "/v1/chat/completions" => Some("chat-completions"),
            "/v1/responses" => Some("responses"),
            "/v1/embeddings" => Some("embeddings"),
            _ => None,
        };
        if let Some(inbound) = inbound {
            return handle_generation(state, snapshot, req, inbound).await;
        }
    }
    json_response(
        StatusCode::NOT_FOUND,
        &error_body(
            format!("Unsupported route: {} {}", method, path),
            "not_found",
        ),
    )
}

fn get_config_value<'a>(config: &'a Value, path: &str) -> Option<&'a Value> {
    let mut current = config;
    for key in path.split('.') {
        current = current.get(key)?;
    }
    Some(current)
}

pub async fn reload_config(state: &AppState, source: &str) -> ReloadOutcome {
    let _guard = state.reload_lock.lock().await;
    let current = match state.runtime.read() {
        Ok(runtime) => runtime.clone(),
        Err(_) => {
            return ReloadOutcome {
                ok: false,
                applied: false,
                config_revision: String::new(),
                restart_required: false,
                restart_fields: vec![],
                error: "Router state is unavailable.".into(),
            };
        }
    };
    let loaded = match load_runtime_config_from_env(&state.config_path, &state.env) {
        Ok(config) => config,
        Err(error) => {
            log_json(
                &state.logger,
                "error",
                "config_reload_failed",
                json_map(vec![
                    ("source", Value::String(source.to_owned())),
                    ("errorName", Value::String("Error".into())),
                    ("errorMessage", Value::String(error.clone())),
                ]),
            );
            return ReloadOutcome {
                ok: false,
                applied: false,
                config_revision: current.config_revision.clone(),
                restart_required: !current.restart_fields.is_empty(),
                restart_fields: current.restart_fields.clone(),
                error,
            };
        }
    };
    let next_revision = heimdall_core::config::runtime_config_revision(&loaded).unwrap_or_default();
    if next_revision == current.config_revision {
        return ReloadOutcome {
            ok: true,
            applied: false,
            config_revision: current.config_revision.clone(),
            restart_required: !current.restart_fields.is_empty(),
            restart_fields: current.restart_fields.clone(),
            error: String::new(),
        };
    }
    let mut restart_fields: Vec<String> = Vec::new();
    for field in RESTART_REQUIRED_FIELDS {
        let current_value = get_config_value(&current.config, field).cloned();
        let next_value = get_config_value(&loaded, field).cloned();
        if current_value != next_value {
            restart_fields.push(field.to_owned());
        }
    }
    let mut effective = loaded;
    for field in &restart_fields {
        if let Some(key) = field.strip_prefix("router.")
            && let Some(value) = get_config_value(&current.config, field).cloned()
            && let Some(router) = effective.get_mut("router").and_then(Value::as_object_mut)
        {
            router.insert(key.to_owned(), value);
        }
    }
    let restart_required = !restart_fields.is_empty();
    let new_runtime = RuntimeState {
        config: effective,
        config_revision: next_revision.clone(),
        restart_fields: restart_fields.clone(),
        circuit_breaker: Arc::new(Mutex::new(VendorCircuitBreaker::new())),
    };
    if let Ok(mut runtime) = state.runtime.write() {
        *runtime = new_runtime;
    }
    log_json(
        &state.logger,
        "info",
        "config_reloaded",
        json_map(vec![
            ("source", Value::String(source.to_owned())),
            ("configRevision", Value::String(next_revision.clone())),
            ("restartRequired", Value::Bool(restart_required)),
            (
                "restartFields",
                Value::Array(restart_fields.iter().cloned().map(Value::String).collect()),
            ),
        ]),
    );
    ReloadOutcome {
        ok: true,
        applied: true,
        config_revision: next_revision,
        restart_required,
        restart_fields,
        error: String::new(),
    }
}

pub fn spawn_config_watcher(state: SharedState, mut shutdown: watch::Receiver<bool>) {
    tokio::spawn(async move {
        let config_path = state.config_path.clone();
        let mut last_seen: Option<Vec<u8>> = std::fs::read(&config_path).ok();
        let mut pending: Option<(Vec<u8>, Instant)> = None;
        let mut last_attempted: Option<Vec<u8>> = last_seen.clone();
        let mut interval = tokio::time::interval(Duration::from_millis(50));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = interval.tick() => {
                    if let Ok(bytes) = std::fs::read(&config_path)
                        && last_seen.as_deref() != Some(bytes.as_slice())
                    {
                        last_seen = Some(bytes.clone());
                        pending = Some((bytes, Instant::now()));
                    }
                    if let Some((bytes, changed_at)) = &pending
                        && changed_at.elapsed() >= CONFIG_WATCH_DEBOUNCE
                    {
                        let bytes = bytes.clone();
                        pending = None;
                        if last_attempted.as_deref() != Some(bytes.as_slice()) {
                            last_attempted = Some(bytes);
                            let _ = reload_config(&state, "file-watch").await;
                        }
                    }
                }
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        break;
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::extract::State;
    use axum::http::Request;
    use heimdall_core::config::normalize_config;
    use serde_json::json;

    fn make_state(api_key: &str) -> (SharedState, mpsc::UnboundedReceiver<RouterToMain>, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "heimdall-router-inbox-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let config = normalize_config(Some(&json!({
            "router": { "apiKey": api_key }
        })));
        let (tx, rx) = mpsc::unbounded_channel();
        let state = Arc::new(AppState {
            config_path: dir.join("config.json"),
            env: HashMap::new(),
            runtime: RwLock::new(RuntimeState {
                config,
                config_revision: String::new(),
                restart_fields: vec![],
                circuit_breaker: Arc::new(Mutex::new(VendorCircuitBreaker::new())),
            }),
            pricing: Arc::new(RwLock::new(PricingState::builtin())),
            logger: Logger::new(&dir),
            usage_store: UsageStore::new(&dir),
            inbox_store: SessionStore::new(&dir),
            control_tx: Some(tx),
            instance_id: "test".into(),
            management_token: None,
            reload_lock: tokio::sync::Mutex::new(()),
        });
        (state, rx, dir)
    }

    async fn read_json_body(resp: axum::response::Response) -> Value {
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn test_aggregate_failure_status() {
        // All 429
        let f1 = vec![json!({"statusCode": 429}), json!({"statusCode": 429})];
        assert_eq!(aggregate_failure_status(&f1), Some(429));

        // Mixed
        let f2 = vec![json!({"statusCode": 429}), json!({"statusCode": 500})];
        assert_eq!(aggregate_failure_status(&f2), None);

        // Empty
        let f3 = vec![];
        assert_eq!(aggregate_failure_status(&f3), None);
    }

    #[test]
    fn test_all_failures_timed_out() {
        let f1 = vec![
            json!({"errorName": "AbortError"}),
            json!({"errorType": "timeout"}),
        ];
        assert!(all_failures_timed_out(&f1));

        let f2 = vec![
            json!({"errorName": "AbortError"}),
            json!({"statusCode": 500}),
        ];
        assert!(!all_failures_timed_out(&f2));
    }

    #[tokio::test]
    async fn inbox_endpoints_require_auth_and_emit_updates() {
        let (state, mut rx, dir) = make_state("secret-key");

        // Unauthenticated request rejected.
        let unauth_req = Request::builder()
            .method("GET")
            .uri("/v1/inbox/sessions")
            .body(Body::empty())
            .unwrap();
        let unauth_resp = handle_request(State(state.clone()), unauth_req).await;
        assert_eq!(unauth_resp.status(), StatusCode::UNAUTHORIZED);

        // Enqueue using Bearer token.
        let enqueue_req = Request::builder()
            .method("POST")
            .uri("/v1/inbox/event?source=codex")
            .header(AUTHORIZATION, "Bearer secret-key")
            .header(CONTENT_TYPE, "application/json")
            .body(Body::from(
                r#"{"thread-id":"t1","cwd":"/repo/demo","last-assistant-message":"Done"}"#,
            ))
            .unwrap();
        let enqueue_resp = handle_request(State(state.clone()), enqueue_req).await;
        assert_eq!(enqueue_resp.status(), StatusCode::OK);
        let enqueued = read_json_body(enqueue_resp).await;
        assert_eq!(enqueued["ok"], true);
        let item_id = enqueued["item"]["id"].as_str().unwrap().to_owned();
        assert_eq!(rx.try_recv().unwrap(), RouterToMain::InboxUpdated);

        // List using X-Heimdall-Token header.
        let list_req = Request::builder()
            .method("GET")
            .uri("/v1/inbox/sessions")
            .header("x-heimdall-token", "secret-key")
            .body(Body::empty())
            .unwrap();
        let list_resp = handle_request(State(state.clone()), list_req).await;
        assert_eq!(list_resp.status(), StatusCode::OK);
        let listed = read_json_body(list_resp).await;
        assert_eq!(listed["items"].as_array().unwrap().len(), 1);

        // Delete one.
        let del_req = Request::builder()
            .method("DELETE")
            .uri(format!("/v1/inbox/sessions/{item_id}"))
            .header(AUTHORIZATION, "Bearer secret-key")
            .body(Body::empty())
            .unwrap();
        let del_resp = handle_request(State(state.clone()), del_req).await;
        assert_eq!(del_resp.status(), StatusCode::OK);
        let deleted = read_json_body(del_resp).await;
        assert_eq!(deleted["removed"], true);
        assert_eq!(rx.try_recv().unwrap(), RouterToMain::InboxUpdated);

        // Clear all.
        let clear_req = Request::builder()
            .method("DELETE")
            .uri("/v1/inbox/sessions")
            .header(AUTHORIZATION, "Bearer secret-key")
            .body(Body::empty())
            .unwrap();
        let clear_resp = handle_request(State(state.clone()), clear_req).await;
        assert_eq!(clear_resp.status(), StatusCode::OK);
        assert_eq!(rx.try_recv().unwrap(), RouterToMain::InboxUpdated);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
