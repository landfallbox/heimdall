use crate::config::{
    js_number, js_string, json_number, normalize_config, normalize_vendor, validate_config,
};
use crate::protocol::normalize_request_format;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

fn env_value<'a>(env: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
    env.get(name).map(String::as_str)
}

fn env_truthy<'a>(env: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
    env.get(name)
        .map(String::as_str)
        .filter(|value| !value.trim().is_empty())
}

fn vendor_from_environment(
    env: &HashMap<String, String>,
    prefix: &str,
    fallback_name: &str,
) -> Option<Value> {
    let base_url = env_value(env, &format!("{prefix}_BASE_URL"));
    let api_key = env_value(env, &format!("{prefix}_API_KEY"));
    if base_url.is_none() && api_key.is_none() {
        return None;
    }
    let mut vendor = Map::new();
    vendor.insert(
        "name".into(),
        Value::String(
            env_truthy(env, &format!("{prefix}_NAME"))
                .unwrap_or(fallback_name)
                .to_owned(),
        ),
    );
    vendor.insert(
        "baseUrl".into(),
        Value::String(base_url.unwrap_or("").to_owned()),
    );
    vendor.insert("models".into(), Value::Array(vec![]));
    vendor.insert("apiKeyHeader".into(), Value::String("authorization".into()));
    if let Some(api_key) = api_key {
        vendor.insert("apiKey".into(), Value::String(api_key.to_owned()));
    }
    vendor.insert(
        "requestFormat".into(),
        Value::String(
            normalize_request_format(
                env_value(env, &format!("{prefix}_REQUEST_FORMAT"))
                    .map(|v| Value::String(v.to_owned()))
                    .as_ref(),
            )
            .to_owned(),
        ),
    );
    vendor.insert(
        "authentication".into(),
        Value::String(
            if api_key.is_some_and(|v| !v.is_empty()) {
                "api-key"
            } else {
                "none"
            }
            .into(),
        ),
    );
    vendor.insert("enabled".into(), Value::Bool(true));
    let enable_thinking = env_value(env, &format!("{prefix}_ENABLE_THINKING")) == Some("1");
    vendor.insert("enableThinking".into(), Value::Bool(enable_thinking));
    if let Some(model) = env_value(env, &format!("{prefix}_MODEL")) {
        let model = model.trim();
        if !model.is_empty() {
            let mut model_entry = Map::new();
            model_entry.insert("id".into(), Value::String(model.to_owned()));
            model_entry.insert("enabled".into(), Value::Bool(true));
            vendor.insert(
                "models".into(),
                Value::Array(vec![Value::Object(model_entry)]),
            );
        }
    }
    Some(Value::Object(vendor))
}

fn normalize_runtime_vendor_models(vendor: &Value) -> Vec<Value> {
    let object = vendor.as_object();
    let models = object
        .and_then(|map| map.get("models"))
        .and_then(Value::as_array);
    let enable_thinking = object
        .and_then(|map| map.get("enableThinking"))
        .is_some_and(|value| value == &Value::Bool(true));
    if models.is_none_or(|models| models.is_empty()) {
        let legacy_id = object
            .and_then(|map| map.get("model"))
            .map(|value| js_string(value).trim().to_owned())
            .unwrap_or_default();
        if legacy_id.is_empty() {
            return vec![];
        }
        let mut model = Map::new();
        model.insert("id".into(), Value::String(legacy_id));
        model.insert("enabled".into(), Value::Bool(true));
        if enable_thinking {
            model.insert("enableThinking".into(), Value::Bool(true));
        }
        return vec![Value::Object(model)];
    }
    models
        .unwrap_or(&vec![])
        .iter()
        .filter_map(|model| {
            let object = model.as_object()?;
            let id = object
                .get("id")
                .map(|value| js_string(value).trim().to_owned())
                .unwrap_or_default();
            if id.is_empty() {
                return None;
            }
            let mut out = object.clone();
            out.insert("id".into(), Value::String(id));
            out.insert(
                "enabled".into(),
                Value::Bool(!matches!(object.get("enabled"), Some(Value::Bool(false)))),
            );
            Some(Value::Object(out))
        })
        .collect()
}

pub fn apply_env_and_build_runtime(
    normalized: Value,
    env: &HashMap<String, String>,
) -> Result<Value, String> {
    let mut root = normalized.as_object().cloned().unwrap_or_default();
    let mut router = root
        .get("router")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    if let Some(host) = env_value(env, "HOST")
        .filter(|v| !v.is_empty())
        .or_else(|| env_value(env, "ROUTER_HOST").filter(|v| !v.is_empty()))
    {
        router.insert("host".into(), Value::String(host.to_owned()));
    }
    if let Some(port) = env_value(env, "PORT")
        .filter(|v| !v.is_empty())
        .or_else(|| env_value(env, "ROUTER_PORT").filter(|v| !v.is_empty()))
    {
        router.insert(
            "port".into(),
            json_number(js_number(&Value::String(port.to_owned()))),
        );
    }
    if let Some(api_key) = env.get("ROUTER_API_KEY") {
        router.insert("apiKey".into(), Value::String(api_key.clone()));
    }
    root.insert("router".into(), Value::Object(router.clone()));

    let source_vendors: Vec<Value> = match root.get("vendors").and_then(Value::as_array) {
        Some(vendors) if !vendors.is_empty() => vendors.clone(),
        _ => [("VENDOR_A", "vendor-a"), ("VENDOR_B", "vendor-b")]
            .into_iter()
            .filter_map(|(prefix, fallback)| vendor_from_environment(env, prefix, fallback))
            .collect(),
    };

    let request_timeout = router
        .get("requestTimeoutMs")
        .map(js_number)
        .unwrap_or(30000.0);

    let mut runtime_vendors: Vec<Value> = Vec::new();
    for (priority, source) in source_vendors.into_iter().enumerate() {
        let normalized_vendor = normalize_vendor(Some(&source));
        let Some(mut vendor_map) = normalized_vendor.as_object().cloned() else {
            continue;
        };
        vendor_map.insert("priority".into(), json_number(priority as f64));
        if matches!(vendor_map.get("enabled"), Some(Value::Bool(false))) {
            continue;
        }
        let models = normalize_runtime_vendor_models(&normalized_vendor);
        vendor_map.insert("models".into(), Value::Array(models.clone()));
        vendor_map.insert("timeoutMs".into(), json_number(request_timeout));
        let has_enabled_model = models.iter().any(|model| {
            model
                .get("enabled")
                .is_none_or(|value| value != &Value::Bool(false))
        });
        if has_enabled_model {
            runtime_vendors.push(Value::Object(vendor_map));
        }
    }
    root.insert("vendors".into(), Value::Array(runtime_vendors));

    let runtime = Value::Object(root);
    validate_config(&runtime, true, "config.json")?;
    Ok(runtime)
}

pub fn runtime_root_from_env(env: &HashMap<String, String>) -> PathBuf {
    env_truthy(env, "HEIMDALL_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
}

pub fn load_runtime_config_from_env(
    config_path: &Path,
    env: &HashMap<String, String>,
) -> Result<Value, String> {
    let file_config = if config_path.exists() {
        let text = fs::read_to_string(config_path).map_err(|error| error.to_string())?;
        serde_json::from_str::<Value>(&text).map_err(|error| error.to_string())?
    } else {
        Value::Object(Map::new())
    };
    let normalized = normalize_config(Some(&file_config));
    apply_env_and_build_runtime(normalized, env)
}
