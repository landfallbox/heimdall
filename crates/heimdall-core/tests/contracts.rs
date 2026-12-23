use heimdall_core::config::{normalize_config, runtime_config_revision, validate_config};
use heimdall_core::control::{HealthBody, MainToRouter, NativeRequest, RouterPid, RouterToMain};
use heimdall_core::data_dir::read_pointer;
use heimdall_core::logger::{LogLevel, format_log_line};
use heimdall_core::model_info::parse_remote_model_info;
use heimdall_core::pricing::validate_remote_pricing;
use heimdall_core::usage::{estimate_usage_cost, normalize_usage, normalize_usage_event};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;

fn fixture_path(relative: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("test")
        .join("fixtures")
        .join("contracts")
        .join(relative)
}

fn repo_path(relative: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join(relative)
}

fn read_json(relative: &str) -> Value {
    let text = fs::read_to_string(fixture_path(relative)).expect("read fixture");
    serde_json::from_str(&text).expect("parse fixture")
}

#[test]
fn config_contract_matches_fixtures() {
    let fixture = read_json("config.json");
    for case in fixture["cases"].as_array().expect("cases") {
        let name = case["name"].as_str().expect("name");
        let normalized = normalize_config(Some(&case["input"]));
        assert_eq!(
            normalized, case["expectedNormalized"],
            "normalized config mismatch: {name}"
        );

        let revision = runtime_config_revision(&normalized).expect("revision");
        assert_eq!(
            revision, case["expectedRevision"],
            "config revision mismatch: {name}"
        );

        let valid_without = validate_config(&normalized, false, "config.json").is_ok();
        assert_eq!(
            valid_without,
            case["validWithoutVendors"].as_bool().unwrap(),
            "validWithoutVendors mismatch: {name}"
        );
        let valid_with = validate_config(&normalized, true, "config.json").is_ok();
        assert_eq!(
            valid_with,
            case["validWithVendors"].as_bool().unwrap(),
            "validWithVendors mismatch: {name}"
        );
    }
}

#[test]
fn pointer_contract_matches_fixtures() {
    let fixture = read_json("pointer/expected.json");
    for (file_name, expected) in fixture.as_object().expect("object") {
        let path = fixture_path("pointer").join(file_name);
        let actual = read_pointer(&path).expect("read pointer");
        let expected = expected.as_str().map(ToOwned::to_owned);
        assert_eq!(actual, expected, "pointer mismatch: {file_name}");
    }
}

#[test]
fn usage_event_contract_matches_fixtures() {
    let fixture = read_json("usage/events.json");
    for case in fixture["cases"].as_array().expect("cases") {
        let name = case["name"].as_str().expect("name");
        let actual = normalize_usage_event(&case["input"], "2026-12-19T00:00:00.000Z")
            .expect("normalize usage event");
        assert_eq!(actual, case["expected"], "usage event mismatch: {name}");
    }
}

#[test]
fn normalize_usage_contract_matches_fixtures() {
    let fixture = read_json("usage/normalize.json");
    for case in fixture["cases"].as_array().expect("cases") {
        let name = case["name"].as_str().expect("name");
        let actual =
            normalize_usage(&case["body"], case["format"].as_str().unwrap()).unwrap_or(Value::Null);
        assert_eq!(actual, case["expected"], "normalizeUsage mismatch: {name}");
    }
}

#[test]
fn usage_cost_contract_matches_fixtures() {
    let fixture = read_json("usage/cost.json");
    for case in fixture["cases"].as_array().expect("cases") {
        let name = case["name"].as_str().expect("name");
        let usage = if case["usage"].is_null() {
            None
        } else {
            Some(&case["usage"])
        };
        let actual = estimate_usage_cost(usage, Some(&case["pricing"])).unwrap_or(Value::Null);
        assert_eq!(
            actual, case["expected"],
            "estimateUsageCost mismatch: {name}"
        );
    }
}

#[test]
fn log_contract_matches_fixtures() {
    let fixture = read_json("log/cases.json");
    for case in fixture["cases"].as_array().expect("cases") {
        let level = match case["level"].as_str().unwrap() {
            "debug" => LogLevel::Debug,
            "info" => LogLevel::Info,
            "warn" => LogLevel::Warn,
            "error" => LogLevel::Error,
            other => panic!("unknown level {other}"),
        };
        let line = format_log_line(
            "2026-12-19T00:00:00.000Z",
            level,
            case["event"].as_str().unwrap(),
            case["data"].as_object(),
        );
        let mut actual = line.as_object().cloned().unwrap();
        actual.remove("time");
        assert_eq!(
            Value::Object(actual),
            case["expected"],
            "log line mismatch: {}",
            case["event"]
        );
    }
}

#[test]
fn cache_contract_matches_fixtures_and_bundled_data() {
    let valid_pricing = read_json("cache/pricing-valid.json");
    assert_eq!(
        validate_remote_pricing(&valid_pricing).expect("valid pricing"),
        valid_pricing
    );
    assert!(validate_remote_pricing(&read_json("cache/pricing-invalid.json")).is_err());

    let valid_model_info = read_json("cache/model-info-valid.json");
    assert_eq!(
        parse_remote_model_info(&valid_model_info).expect("valid model info"),
        valid_model_info
    );
    assert!(parse_remote_model_info(&read_json("cache/model-info-invalid.json")).is_err());

    let bundled_pricing: Value =
        serde_json::from_str(&fs::read_to_string(repo_path("data/pricing.json")).unwrap()).unwrap();
    validate_remote_pricing(&bundled_pricing).expect("bundled pricing valid");
    let bundled_model_info: Value =
        serde_json::from_str(&fs::read_to_string(repo_path("data/model-info.json")).unwrap())
            .unwrap();
    parse_remote_model_info(&bundled_model_info).expect("bundled model info valid");
}

#[test]
fn control_contract_matches_fixtures() {
    let fixture = read_json("control/messages.json");
    for item in fixture["mainToRouter"].as_array().expect("mainToRouter") {
        let line = item["line"].as_str().unwrap();
        let parsed = MainToRouter::parse(line).expect("parse main->router");
        assert_eq!(parsed.to_line(), line);
        assert_eq!(serde_json::to_value(&parsed).unwrap(), item["value"]);
    }
    for item in fixture["routerToMain"].as_array().expect("routerToMain") {
        let line = item["line"].as_str().unwrap();
        let parsed = RouterToMain::parse(line).expect("parse router->main");
        assert_eq!(parsed.to_line(), line);
        assert_eq!(serde_json::to_value(&parsed).unwrap(), item["value"]);
    }
    for item in fixture["nativeRequests"]
        .as_array()
        .expect("nativeRequests")
    {
        let line = item["line"].as_str().unwrap();
        let parsed = NativeRequest::parse(line).expect("parse native request");
        assert_eq!(parsed.to_line(), line);
        assert_eq!(serde_json::to_value(&parsed).unwrap(), item["value"]);
    }
    let health: HealthBody = serde_json::from_value(fixture["health"].clone()).expect("health");
    assert!(health.ok);
    let pid: RouterPid = serde_json::from_value(fixture["routerPid"].clone()).expect("pid");
    assert_eq!(pid.pid, 12345);
}
