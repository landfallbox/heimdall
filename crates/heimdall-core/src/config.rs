use serde_json::{Map, Number, Value};
use std::collections::HashSet;

pub const REASONING_EFFORT_LEVELS: [&str; 6] = ["none", "low", "medium", "high", "xhigh", "max"];
const PRESET_PRICING_MODES: [&str; 14] = [
    "openai",
    "deepseek",
    "anthropic",
    "google",
    "kimi",
    "glm",
    "mimo",
    "minimax",
    "stepfun",
    "qwen",
    "sensenova",
    "volcengine",
    "meta",
    "xai",
];
const LOOPBACK_HOSTS: [&str; 3] = ["127.0.0.1", "localhost", "::1"];

pub(crate) fn is_plain_object(value: &Value) -> bool {
    matches!(value, Value::Object(_))
}

pub fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub fn js_string(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                integer.to_string()
            } else if let Some(integer) = number.as_u64() {
                integer.to_string()
            } else {
                number.as_f64().map(|n| n.to_string()).unwrap_or_default()
            }
        }
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

pub fn js_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(flag) => {
            if *flag {
                1.0
            } else {
                0.0
            }
        }
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                0.0
            } else {
                trimmed.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Value::Array(items) => {
            if items.is_empty() {
                0.0
            } else if items.len() == 1 {
                js_number(&items[0])
            } else {
                f64::NAN
            }
        }
        Value::Object(_) => f64::NAN,
    }
}

pub(crate) fn json_number(number: f64) -> Value {
    if !number.is_finite() {
        return Value::Null;
    }
    if number.fract() == 0.0 && number >= i64::MIN as f64 && number <= i64::MAX as f64 {
        return Value::Number(Number::from(number as i64));
    }
    Number::from_f64(number)
        .map(Value::Number)
        .unwrap_or(Value::Null)
}

fn string_or(value: &Value, fallback: &str) -> String {
    if js_truthy(value) {
        js_string(value)
    } else {
        fallback.to_owned()
    }
}

fn number_or(value: &Value, fallback: f64) -> f64 {
    if js_truthy(value) {
        js_number(value)
    } else {
        fallback
    }
}

fn get<'a>(object: Option<&'a Map<String, Value>>, key: &str) -> &'a Value {
    static NULL: Value = Value::Null;
    object.and_then(|map| map.get(key)).unwrap_or(&NULL)
}

pub fn default_config() -> Value {
    let mut app = Map::new();
    app.insert("closeBehavior".into(), Value::String("tray".into()));
    app.insert("startAtLogin".into(), Value::Bool(false));
    app.insert("syncVsCodeModels".into(), Value::Bool(false));
    app.insert("theme".into(), Value::String("system".into()));
    app.insert("uiScale".into(), Value::String("auto".into()));

    let mut router = Map::new();
    router.insert("host".into(), Value::String("127.0.0.1".into()));
    router.insert("port".into(), json_number(4000.0));
    router.insert("apiKey".into(), Value::String(String::new()));
    router.insert("requestTimeoutMs".into(), json_number(30000.0));
    router.insert("maxBodyBytes".into(), json_number(52_428_800.0));
    router.insert(
        "fallbackStatusCodes".into(),
        Value::Array(
            [408, 409, 425, 429, 500, 502, 503, 504]
                .into_iter()
                .map(|code| json_number(code as f64))
                .collect(),
        ),
    );

    let mut inbox = Map::new();
    inbox.insert("enabled".into(), Value::Bool(true));
    inbox.insert("hotkeyEnabled".into(), Value::Bool(true));
    inbox.insert("capsuleEnabled".into(), Value::Bool(false));
    inbox.insert("hotkey".into(), Value::String("Ctrl+Shift+Y".into()));
    inbox.insert("agentsAutoInitialized".into(), Value::Bool(false));
    inbox.insert("capsulePosition".into(), Value::Null);

    let mut root = Map::new();
    root.insert("app".into(), Value::Object(app));
    root.insert("router".into(), Value::Object(router));
    root.insert("vendors".into(), Value::Array(vec![]));
    root.insert("inbox".into(), Value::Object(inbox));
    Value::Object(root)
}

pub fn deep_merge(base: Value, override_value: Value) -> Value {
    let base_is_array = base.is_array();
    let override_is_array = override_value.is_array();
    if base_is_array || override_is_array {
        return if override_value.is_null() {
            base
        } else {
            override_value
        };
    }

    if let (Value::Object(mut base_map), Value::Object(override_map)) =
        (base.clone(), override_value.clone())
    {
        for (key, value) in override_map {
            let next = match base_map.get(&key).cloned() {
                Some(base_value) => deep_merge(base_value, value),
                None => {
                    if value.is_null() {
                        continue;
                    }
                    deep_merge(Value::Null, value)
                }
            };
            base_map.insert(key, next);
        }
        return Value::Object(base_map);
    }

    if override_value.is_null() {
        base
    } else {
        override_value
    }
}

pub fn normalize_config(config: Option<&Value>) -> Value {
    let merged = deep_merge(
        default_config(),
        match config {
            Some(value) if is_plain_object(value) => value.clone(),
            _ => Value::Object(Map::new()),
        },
    );
    let app = merged.get("app").and_then(Value::as_object);
    let router = merged.get("router").and_then(Value::as_object);
    let vendors = merged.get("vendors").and_then(Value::as_array);
    let inbox = merged.get("inbox").and_then(Value::as_object);

    let mut app_out = Map::new();
    let close_behavior = match get(app, "closeBehavior").as_str() {
        Some("tray") => "tray",
        Some("exit") => "exit",
        Some("ask") => "ask",
        _ => "tray",
    };
    let theme = match get(app, "theme").as_str() {
        Some("system") => "system",
        Some("light") => "light",
        Some("dark") => "dark",
        _ => "system",
    };
    let ui_scale = match get(app, "uiScale").as_str() {
        Some("auto" | "90" | "100" | "110" | "125" | "150") => {
            get(app, "uiScale").as_str().unwrap()
        }
        _ => "auto",
    };
    app_out.insert("closeBehavior".into(), Value::String(close_behavior.into()));
    app_out.insert(
        "startAtLogin".into(),
        Value::Bool(matches!(get(app, "startAtLogin"), Value::Bool(true))),
    );
    app_out.insert(
        "syncVsCodeModels".into(),
        Value::Bool(matches!(get(app, "syncVsCodeModels"), Value::Bool(true))),
    );
    app_out.insert("theme".into(), Value::String(theme.into()));
    app_out.insert("uiScale".into(), Value::String(ui_scale.into()));

    let host = string_or(get(router, "host"), "127.0.0.1");
    let host = if host.trim().is_empty() {
        "127.0.0.1".to_owned()
    } else {
        host.trim().to_owned()
    };
    let port = number_or(get(router, "port"), 4000.0);
    let api_key = string_or(get(router, "apiKey"), "");
    let request_timeout = number_or(get(router, "requestTimeoutMs"), 30000.0);
    let max_body = number_or(get(router, "maxBodyBytes"), 52_428_800.0);
    let fallback_codes = match get(router, "fallbackStatusCodes") {
        Value::Array(codes) => {
            let mut result = Vec::new();
            let mut seen = HashSet::new();
            for code in codes {
                let number = js_number(code);
                if number.is_finite() && number.fract() == 0.0 && (100.0..=599.0).contains(&number)
                {
                    let code = number as i64;
                    if seen.insert(code) {
                        result.push(json_number(code as f64));
                    }
                }
            }
            result
        }
        _ => [408, 409, 425, 429, 500, 502, 503, 504]
            .into_iter()
            .map(|code| json_number(code as f64))
            .collect(),
    };

    let mut router_out = Map::new();
    router_out.insert("host".into(), Value::String(host));
    router_out.insert("port".into(), json_number(port));
    router_out.insert("apiKey".into(), Value::String(api_key));
    router_out.insert("requestTimeoutMs".into(), json_number(request_timeout));
    router_out.insert("maxBodyBytes".into(), json_number(max_body));
    router_out.insert("fallbackStatusCodes".into(), Value::Array(fallback_codes));

    let vendors_out = match vendors {
        Some(items) => Value::Array(
            items
                .iter()
                .map(|vendor| normalize_vendor(Some(vendor)))
                .collect(),
        ),
        None => Value::Array(vec![]),
    };

    let inbox_enabled = !matches!(get(inbox, "enabled"), Value::Bool(false));
    let mut hotkey_enabled = !matches!(get(inbox, "hotkeyEnabled"), Value::Bool(false));
    let capsule_enabled = matches!(get(inbox, "capsuleEnabled"), Value::Bool(true));
    if !hotkey_enabled && !capsule_enabled {
        hotkey_enabled = true;
    }
    let hotkey = match get(inbox, "hotkey").as_str() {
        Some(text) if !text.trim().is_empty() => text.trim().to_owned(),
        _ => "Ctrl+Shift+Y".to_owned(),
    };
    let agents_auto_initialized = matches!(get(inbox, "agentsAutoInitialized"), Value::Bool(true));
    let capsule_position = match get(inbox, "capsulePosition").as_object() {
        Some(pos) => {
            let x = pos.get("x").and_then(Value::as_f64);
            let y = pos.get("y").and_then(Value::as_f64);
            match (x, y) {
                (Some(x), Some(y)) if x.is_finite() && y.is_finite() => {
                    let mut out_pos = Map::new();
                    out_pos.insert("x".into(), json_number(x.round()));
                    out_pos.insert("y".into(), json_number(y.round()));
                    Value::Object(out_pos)
                }
                _ => Value::Null,
            }
        }
        None => Value::Null,
    };
    let mut inbox_out = Map::new();
    inbox_out.insert("enabled".into(), Value::Bool(inbox_enabled));
    inbox_out.insert("hotkeyEnabled".into(), Value::Bool(hotkey_enabled));
    inbox_out.insert("capsuleEnabled".into(), Value::Bool(capsule_enabled));
    inbox_out.insert("hotkey".into(), Value::String(hotkey));
    inbox_out.insert(
        "agentsAutoInitialized".into(),
        Value::Bool(agents_auto_initialized),
    );
    inbox_out.insert("capsulePosition".into(), capsule_position);

    let mut out = Map::new();
    out.insert("app".into(), Value::Object(app_out));
    out.insert("router".into(), Value::Object(router_out));
    out.insert("vendors".into(), vendors_out);
    out.insert("inbox".into(), Value::Object(inbox_out));
    Value::Object(out)
}

fn normalize_request_format(value: &Value) -> &'static str {
    match value.as_str() {
        Some("chat-completions") => "chat-completions",
        Some("responses") => "responses",
        Some("embeddings") => "embeddings",
        Some("custom") => "custom",
        _ => "chat-completions",
    }
}

fn normalize_api_key_header(value: &Value) -> &'static str {
    let raw = string_or(value, "authorization");
    match raw.trim().to_lowercase().as_str() {
        "authorization" => "authorization",
        "api-key" => "api-key",
        "x-api-key" => "x-api-key",
        _ => "authorization",
    }
}

pub fn normalize_vendor(vendor: Option<&Value>) -> Value {
    let object = vendor.and_then(Value::as_object);
    let mut item = object.cloned().unwrap_or_default();

    let name = string_or(get(object, "name"), "").trim().to_owned();
    let base_url = string_or(get(object, "baseUrl"), "").trim().to_owned();
    let model_value = get(object, "models");
    let explicit_models = model_value.is_array();
    let legacy_model = get(object, "model");
    let models = normalize_vendor_models(model_value, explicit_models, legacy_model);

    let authentication = if get(object, "authentication").as_str() == Some("api-key")
        || (!js_truthy(get(object, "authentication")) && js_truthy(get(object, "apiKey")))
    {
        "api-key"
    } else {
        "none"
    };
    let api_key_header = normalize_api_key_header(get(object, "apiKeyHeader"));
    let request_format = normalize_request_format(get(object, "requestFormat"));
    let enabled = !matches!(get(object, "enabled"), Value::Bool(false));

    item.insert("name".into(), Value::String(name));
    item.insert("baseUrl".into(), Value::String(base_url));
    item.insert("models".into(), Value::Array(models));
    item.insert(
        "authentication".into(),
        Value::String(authentication.into()),
    );
    item.insert("apiKeyHeader".into(), Value::String(api_key_header.into()));
    item.insert("requestFormat".into(), Value::String(request_format.into()));
    item.insert("enabled".into(), Value::Bool(enabled));

    for key in [
        "apiKey",
        "chatCompletionsPath",
        "responsesPath",
        "embeddingsPath",
    ] {
        if item.contains_key(key) {
            let value = string_or(item.get(key).unwrap_or(&Value::Null), "")
                .trim()
                .to_owned();
            if value.is_empty() {
                item.shift_remove(key);
            } else {
                item.insert(key.into(), Value::String(value));
            }
        }
    }

    item.shift_remove("timeoutMs");
    item.shift_remove("apiKeyEnv");
    item.shift_remove("headers");
    item.shift_remove("model");

    if authentication == "none" {
        item.shift_remove("apiKey");
    }

    Value::Object(item)
}

fn normalize_vendor_models(
    value: &Value,
    has_explicit_models: bool,
    legacy_model: &Value,
) -> Vec<Value> {
    if !has_explicit_models {
        let legacy = string_or(legacy_model, "").trim().to_owned();
        if legacy.is_empty() {
            return vec![];
        }
        let mut model = Map::new();
        model.insert("id".into(), Value::String(legacy));
        model.insert("enabled".into(), Value::Bool(true));
        return vec![Value::Object(model)];
    }

    let Some(items) = value.as_array() else {
        return vec![];
    };
    items
        .iter()
        .map(normalize_vendor_model)
        .filter(|model| {
            model
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| !id.is_empty())
        })
        .collect()
}

fn normalize_vendor_model(model: &Value) -> Value {
    if let Value::String(raw) = model {
        let mut out = Map::new();
        out.insert("id".into(), Value::String(raw.trim().to_owned()));
        out.insert("enabled".into(), Value::Bool(true));
        return Value::Object(out);
    }

    let object = model.as_object();
    let mut out = object.cloned().unwrap_or_default();
    let id_value = {
        let id = get(object, "id");
        if js_truthy(id) {
            id.clone()
        } else {
            get(object, "model").clone()
        }
    };
    let id = string_or(&id_value, "").trim().to_owned();
    out.insert("id".into(), Value::String(id));
    out.insert(
        "enabled".into(),
        Value::Bool(!matches!(get(object, "enabled"), Value::Bool(false))),
    );

    match normalize_model_pricing(get(object, "pricing")) {
        Some(pricing) => {
            out.insert("pricing".into(), pricing);
        }
        None => {
            out.shift_remove("pricing");
        }
    }

    if matches!(get(object, "enableThinking"), Value::Bool(true)) {
        out.insert("enableThinking".into(), Value::Bool(true));
    } else {
        out.shift_remove("enableThinking");
    }

    match normalize_model_vscode_metadata(get(object, "vscode")) {
        Some(metadata) => {
            out.insert("vscode".into(), metadata);
        }
        None => {
            out.shift_remove("vscode");
        }
    }

    Value::Object(out)
}

fn normalize_model_pricing(value: &Value) -> Option<Value> {
    if !js_truthy(value) {
        return None;
    }
    let object = value.as_object();
    let mode = get(object, "mode").as_str().unwrap_or("");
    if PRESET_PRICING_MODES.contains(&mode) {
        let mut out = Map::new();
        out.insert("mode".into(), Value::String(mode.to_owned()));
        return Some(Value::Object(out));
    }
    if mode != "custom" {
        return None;
    }
    let currency_raw = string_or(get(object, "currency"), "USD")
        .trim()
        .to_uppercase();
    let currency = if currency_raw.is_empty() {
        "USD".to_owned()
    } else {
        currency_raw
    };
    let cached_value = get(object, "cachedInputPerMillion");
    let cached = if cached_value.is_null() {
        Value::Null
    } else {
        json_number(js_number(cached_value))
    };
    let mut out = Map::new();
    out.insert("mode".into(), Value::String("custom".into()));
    out.insert("currency".into(), Value::String(currency));
    out.insert(
        "inputPerMillion".into(),
        json_number(js_number(get(object, "inputPerMillion"))),
    );
    out.insert("cachedInputPerMillion".into(), cached);
    out.insert(
        "outputPerMillion".into(),
        json_number(js_number(get(object, "outputPerMillion"))),
    );
    Some(Value::Object(out))
}

fn normalize_model_vscode_metadata(value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    let mut out = Map::new();
    let name = string_or(get(Some(object), "name"), "").trim().to_owned();
    if !name.is_empty() {
        out.insert("name".into(), Value::String(name));
    }
    for key in ["toolCalling", "vision", "thinking"] {
        if let Value::Bool(flag) = get(Some(object), key) {
            out.insert(key.into(), Value::Bool(*flag));
        }
    }
    for key in ["contextWindow", "maxOutputTokens"] {
        let value = get(Some(object), key);
        if let Some(number) = value.as_f64()
            && number.fract() == 0.0
            && number > 0.0
        {
            out.insert(key.into(), json_number(number));
        }
    }
    let efforts = get(Some(object), "supportsReasoningEffort");
    if let Some(items) = efforts.as_array() {
        let mut unique = Vec::new();
        for item in items {
            let level = string_or(item, "").trim().to_owned();
            if REASONING_EFFORT_LEVELS.contains(&level.as_str()) && !unique.contains(&level) {
                unique.push(level);
            }
        }
        if !unique.is_empty() {
            out.insert(
                "supportsReasoningEffort".into(),
                Value::Array(unique.into_iter().map(Value::String).collect()),
            );
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(Value::Object(out))
    }
}

fn is_integer_in_range(value: &Value, min: f64, max: f64) -> bool {
    value
        .as_f64()
        .is_some_and(|n| n.is_finite() && n.fract() == 0.0 && n >= min && n <= max)
}

fn is_http_url(value: &Value) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    let trimmed = text.trim();
    match url::Url::parse(trimmed) {
        Ok(parsed) => matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some(),
        Err(_) => false,
    }
}

pub fn validate_config(
    config: &Value,
    require_vendors: bool,
    config_path: &str,
) -> Result<(), String> {
    let mut errors: Vec<String> = Vec::new();
    let root = config.as_object();
    if root.is_none() {
        errors.push("Invalid config: expected an object.".into());
        return Err(errors.join(" "));
    }
    let root = root.expect("checked above");

    let app = root.get("app").and_then(Value::as_object);
    if let Some(app) = app {
        for key in ["closeBehavior", "theme", "uiScale"] {
            if let Some(value) = app.get(key)
                && !value.is_string()
            {
                errors.push(format!("app.{key}: Invalid input"));
            }
        }
    }
    let router = root.get("router").and_then(Value::as_object);
    match router {
        None => errors.push("Invalid input: expected object for router".into()),
        Some(router) => {
            let host_valid = router
                .get("host")
                .and_then(Value::as_str)
                .is_some_and(|host| !host.trim().is_empty());
            if !host_valid {
                errors.push("router.host: Invalid input".into());
            }
            if !router
                .get("port")
                .is_some_and(|value| is_integer_in_range(value, 1.0, 65535.0))
            {
                errors.push("router.port: Invalid input".into());
            }
            if !router
                .get("apiKey")
                .and_then(Value::as_str)
                .is_some_and(|key| !key.trim().is_empty())
            {
                errors.push("router.apiKey is required.".into());
            }
            if !router
                .get("requestTimeoutMs")
                .is_some_and(|value| is_integer_in_range(value, 100.0, f64::MAX))
            {
                errors.push("router.requestTimeoutMs: Invalid input".into());
            }
            if !router
                .get("maxBodyBytes")
                .is_some_and(|value| is_integer_in_range(value, 1024.0, f64::MAX))
            {
                errors.push("router.maxBodyBytes: Invalid input".into());
            }
            match router.get("fallbackStatusCodes") {
                Some(Value::Array(codes)) if !codes.is_empty() => {
                    if codes
                        .iter()
                        .any(|code| !is_integer_in_range(code, 100.0, 599.0))
                    {
                        errors.push("router.fallbackStatusCodes: Invalid status code".into());
                    }
                }
                _ => errors.push("router.fallbackStatusCodes: Invalid input".into()),
            }
        }
    }

    let vendors = root.get("vendors").and_then(Value::as_array);
    match vendors {
        None => errors.push("Invalid input: expected array for vendors".into()),
        Some(vendors) => {
            if require_vendors && vendors.is_empty() {
                errors.push(format!(
                    "No vendors configured. Copy config.example.json to config.json, edit vendors, or set VENDOR_A_* / VENDOR_B_* environment variables. Config path: {config_path}"
                ));
            }
            for vendor in vendors {
                validate_vendor(vendor, &mut errors);
            }
        }
    }

    if let Some(inbox) = root.get("inbox").and_then(Value::as_object) {
        for key in [
            "enabled",
            "hotkeyEnabled",
            "capsuleEnabled",
            "agentsAutoInitialized",
        ] {
            if let Some(value) = inbox.get(key)
                && !value.is_boolean()
            {
                errors.push(format!("inbox.{key}: Invalid input"));
            }
        }
        if let Some(hotkey) = inbox.get("hotkey")
            && !hotkey.as_str().is_some_and(|s| !s.trim().is_empty())
        {
            errors.push("inbox.hotkey: Invalid input".into());
        }
        if let Some(pos) = inbox.get("capsulePosition")
            && !pos.is_null()
        {
            let valid = pos.as_object().is_some_and(|obj| {
                obj.get("x")
                    .and_then(Value::as_f64)
                    .is_some_and(f64::is_finite)
                    && obj
                        .get("y")
                        .and_then(Value::as_f64)
                        .is_some_and(f64::is_finite)
            });
            if !valid {
                errors.push("inbox.capsulePosition: Invalid input".into());
            }
        }
    }

    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join(" "))
    }
}

fn validate_vendor(vendor: &Value, errors: &mut Vec<String>) {
    let Some(object) = vendor.as_object() else {
        errors.push("Invalid input: expected object for vendor".into());
        return;
    };
    if let Some(enabled) = object.get("enabled")
        && !enabled.is_boolean()
    {
        errors.push("Vendor enabled: Invalid input".into());
    }
    if let Some(auth) = object.get("authentication")
        && !matches!(auth.as_str(), Some("none" | "api-key"))
    {
        errors.push("Vendor authentication: Invalid input".into());
    }
    if let Some(header) = object.get("apiKeyHeader")
        && !matches!(
            header.as_str(),
            Some("authorization" | "api-key" | "x-api-key")
        )
    {
        errors.push("Vendor apiKeyHeader: Invalid input".into());
    }
    if let Some(format) = object.get("requestFormat")
        && !matches!(
            format.as_str(),
            Some("chat-completions" | "responses" | "embeddings" | "custom")
        )
    {
        errors.push("Vendor requestFormat: Invalid input".into());
    }
    if let Some(models) = object.get("models")
        && !models.is_array()
    {
        errors.push("Vendor models: Invalid input".into());
    }

    let enabled = !matches!(object.get("enabled"), Some(Value::Bool(false)));
    if !enabled {
        return;
    }

    let name = object
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if name.is_empty() {
        errors.push("Every vendor needs a name.".into());
    }
    if !object.get("baseUrl").is_some_and(is_http_url) {
        errors.push(format!(
            "Vendor {} has an invalid baseUrl.",
            if name.is_empty() { "(unnamed)" } else { name }
        ));
    }
    let authentication = object
        .get("authentication")
        .and_then(Value::as_str)
        .unwrap_or("none");
    let api_key = object
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if authentication == "api-key" && api_key.is_empty() {
        errors.push(format!(
            "Vendor {} requires an API key.",
            if name.is_empty() { "(unnamed)" } else { name }
        ));
    }
    if let Some(models) = object.get("models").and_then(Value::as_array) {
        for model in models {
            let id = model.get("id").and_then(Value::as_str).unwrap_or("").trim();
            if id.is_empty() {
                errors.push(format!(
                    "Vendor {} has a model without an id.",
                    if name.is_empty() { "(unnamed)" } else { name }
                ));
            }
        }
    }
}

pub fn requires_router_api_key(host: &str) -> bool {
    let normalized = host.trim().to_lowercase();
    normalized == "0.0.0.0" || normalized == "::" || !LOOPBACK_HOSTS.contains(&normalized.as_str())
}

pub fn runtime_config_revision(config: &Value) -> Option<String> {
    // The hash input uses the same insertion order as the TS normalized
    // runtime config: { router, vendors }.
    let router = config.get("router")?.clone();
    let vendors = config.get("vendors")?.clone();
    let mut runtime = Map::new();
    runtime.insert("router".into(), router);
    runtime.insert("vendors".into(), vendors);
    let text = serde_json::to_string(&Value::Object(runtime)).ok()?;
    Some(sha256_hex(text.as_bytes()))
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut data = bytes.to_vec();
    let bit_len = (bytes.len() as u64).wrapping_mul(8);
    data.push(0x80);
    while data.len() % 64 != 56 {
        data.push(0);
    }
    data.extend_from_slice(&bit_len.to_be_bytes());
    let (chunks, _) = data.as_chunks::<64>();
    for chunk in chunks {
        let mut w = [0u32; 64];
        for (i, word) in w.iter_mut().take(16).enumerate() {
            *word = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    h.iter().map(|word| format!("{word:08x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn defaults_and_legacy_model() {
        let normalized = normalize_config(Some(&json!({
            "router": {"apiKey": "key"},
            "vendors": [{
                "name": " Demo ",
                "baseUrl": "https://example.com/v1",
                "apiKey": "secret",
                "model": "legacy-model",
                "models": null,
                "timeoutMs": 1,
                "headers": {"x": "y"}
            }]
        })));
        assert_eq!(normalized["router"]["port"], json!(4000));
        let vendor = &normalized["vendors"][0];
        assert_eq!(vendor["name"], json!("Demo"));
        assert_eq!(vendor["authentication"], json!("api-key"));
        assert_eq!(
            vendor["models"],
            json!([{"id":"legacy-model","enabled":true}])
        );
        assert!(vendor.get("model").is_none());
        assert!(vendor.get("headers").is_none());
    }

    #[test]
    fn revision_hashes_runtime_config() {
        let normalized = normalize_config(Some(&json!({
            "router": {"apiKey": "key"},
            "vendors": [{"name":"A","baseUrl":"https://example.com/v1","models":["m"]}]
        })));
        let revision = runtime_config_revision(&normalized).unwrap();
        assert_eq!(revision.len(), 64);
        assert!(revision.chars().all(|ch| ch.is_ascii_hexdigit()));
    }
}
