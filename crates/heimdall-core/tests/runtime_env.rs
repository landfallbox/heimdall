use heimdall_core::config::normalize_config;
use heimdall_core::runtime_config::apply_env_and_build_runtime;
use serde_json::{Value, json};
use std::collections::HashMap;

fn env_map(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs
        .iter()
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect()
}

#[test]
fn env_vendor_fallback_matches_ts_runtime_shape() {
    let normalized = normalize_config(Some(&json!({})));
    let env = env_map(&[
        ("ROUTER_API_KEY", "env-key"),
        ("HOST", "0.0.0.0"),
        ("PORT", "4100"),
        ("VENDOR_A_NAME", "Env A"),
        ("VENDOR_A_BASE_URL", "https://a.example.com/v1"),
        ("VENDOR_A_API_KEY", "sk-a"),
        ("VENDOR_A_MODEL", "env-model"),
        ("VENDOR_A_REQUEST_FORMAT", "responses"),
        ("VENDOR_A_ENABLE_THINKING", "1"),
    ]);
    let runtime = apply_env_and_build_runtime(normalized, &env).expect("runtime");
    assert_eq!(runtime["router"]["host"], json!("0.0.0.0"));
    assert_eq!(runtime["router"]["port"], json!(4100));
    assert_eq!(runtime["router"]["apiKey"], json!("env-key"));
    let vendor = &runtime["vendors"][0];
    assert_eq!(vendor["name"], json!("Env A"));
    assert_eq!(vendor["priority"], json!(0));
    assert_eq!(vendor["authentication"], json!("api-key"));
    assert_eq!(vendor["requestFormat"], json!("responses"));
    assert_eq!(vendor["enabled"], json!(true));
    assert_eq!(
        vendor["models"],
        json!([{"id": "env-model", "enabled": true}])
    );
    assert_eq!(vendor["timeoutMs"], json!(30000));
    assert!(vendor.get("model").is_none());
}

#[test]
fn env_overrides_do_not_replace_configured_vendors() {
    let normalized = normalize_config(Some(&json!({
        "router": {"apiKey": "file-key"},
        "vendors": [{"name": "File", "baseUrl": "https://file.example.com/v1", "models": ["file-model"]}]
    })));
    let env = env_map(&[
        ("VENDOR_A_BASE_URL", "https://a.example.com/v1"),
        ("VENDOR_A_MODEL", "env-model"),
    ]);
    let runtime = apply_env_and_build_runtime(normalized, &env).expect("runtime");
    let vendors = runtime["vendors"].as_array().expect("vendors");
    assert_eq!(vendors.len(), 1);
    assert_eq!(vendors[0]["name"], json!("File"));
    assert_eq!(runtime["router"]["apiKey"], json!("file-key"));
    let _ = Value::Null;
}
