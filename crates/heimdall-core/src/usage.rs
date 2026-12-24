use crate::config::{js_number, js_string, js_truthy, json_number};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Map, Value};

pub const USAGE_FILE_VERSION: i64 = 1;

fn parse_time(value: &Value) -> Option<DateTime<Utc>> {
    match value {
        Value::String(text) => DateTime::parse_from_rfc3339(text)
            .ok()
            .map(|dt| dt.with_timezone(&Utc)),
        Value::Number(number) => {
            let millis = number.as_i64()?;
            DateTime::from_timestamp_millis(millis)
        }
        _ => None,
    }
}

fn iso_to_millis(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn token_count_option(value: &Value) -> Option<i64> {
    if value.is_null() {
        return None;
    }
    let number = js_number(value);
    if number.is_finite() && number >= 0.0 {
        Some(number.trunc() as i64)
    } else {
        None
    }
}

fn token_count_or_zero(value: &Value) -> i64 {
    token_count_option(value).unwrap_or(0)
}

pub fn normalize_usage_event(event: &Value, now_iso: &str) -> Result<Value, String> {
    let object = event.as_object();
    let time_value = object
        .and_then(|map| map.get("time"))
        .filter(|value| js_truthy(value))
        .cloned()
        .unwrap_or_else(|| Value::String(now_iso.to_owned()));
    let time = parse_time(&time_value)
        .ok_or_else(|| "Usage event time must be a valid date.".to_owned())?;

    let get = |key: &str| -> &Value {
        static NULL: Value = Value::Null;
        object.and_then(|map| map.get(key)).unwrap_or(&NULL)
    };

    let usage_value = get("usage");
    let usage_known = js_truthy(usage_value);
    let usage = usage_value.as_object();
    let usage_get = |key: &str| -> &Value {
        static NULL: Value = Value::Null;
        usage.and_then(|map| map.get(key)).unwrap_or(&NULL)
    };

    let format = match get("format").as_str() {
        Some("responses") => "responses",
        Some("embeddings") => "embeddings",
        Some("custom") => "custom",
        _ => "chat-completions",
    };

    let cost_value = get("cost");
    let cost = normalize_cost(cost_value);

    let mut out = Map::new();
    out.insert("version".into(), json_number(USAGE_FILE_VERSION as f64));
    out.insert("time".into(), Value::String(iso_to_millis(time)));
    out.insert(
        "requestId".into(),
        Value::String(js_string(get("requestId"))),
    );
    out.insert("vendor".into(), Value::String(js_string(get("vendor"))));
    out.insert("model".into(), Value::String(js_string(get("model"))));
    out.insert("format".into(), Value::String(format.into()));
    out.insert(
        "stream".into(),
        Value::Bool(matches!(get("stream"), Value::Bool(true))),
    );
    out.insert("usageKnown".into(), Value::Bool(usage_known));
    out.insert(
        "inputTokens".into(),
        json_number(token_count_or_zero(usage_get("inputTokens")) as f64),
    );
    out.insert(
        "cachedInputTokens".into(),
        json_number(token_count_or_zero(usage_get("cachedInputTokens")) as f64),
    );
    out.insert(
        "outputTokens".into(),
        json_number(token_count_or_zero(usage_get("outputTokens")) as f64),
    );
    out.insert(
        "reasoningTokens".into(),
        json_number(token_count_or_zero(usage_get("reasoningTokens")) as f64),
    );
    out.insert(
        "totalTokens".into(),
        json_number(token_count_or_zero(usage_get("totalTokens")) as f64),
    );
    out.insert("cost".into(), cost);

    Ok(Value::Object(out))
}

fn normalize_cost(value: &Value) -> Value {
    let Some(object) = value.as_object() else {
        return Value::Null;
    };
    let amount = js_number(object.get("amount").unwrap_or(&Value::Null));
    let currency = js_string(object.get("currency").unwrap_or(&Value::Null))
        .trim()
        .to_uppercase();
    if !amount.is_finite() || amount < 0.0 || currency.is_empty() {
        return Value::Null;
    }
    let pricing = match object.get("pricing") {
        Some(value) if value.is_object() => value.clone(),
        _ => Value::Null,
    };
    let mut out = Map::new();
    out.insert("amount".into(), json_number(amount));
    out.insert("currency".into(), Value::String(currency));
    out.insert("pricing".into(), pricing);
    Value::Object(out)
}

pub fn usage_file_month(iso_time: &str) -> Option<String> {
    let text = iso_time.get(0..7)?;
    if text.len() == 7 && text.as_bytes().get(4) == Some(&b'-') {
        Some(text.to_owned())
    } else {
        None
    }
}

pub fn normalize_usage(body: &Value, format: &str) -> Option<Value> {
    let usage = body.get("usage")?.as_object()?;
    let responses_format = format == "responses";
    let input_tokens = token_count_option(usage.get(if responses_format {
        "input_tokens"
    } else {
        "prompt_tokens"
    })?);
    let output_tokens = token_count_option(usage.get(if responses_format {
        "output_tokens"
    } else {
        "completion_tokens"
    })?);
    let reported_total = token_count_option(usage.get("total_tokens").unwrap_or(&Value::Null));
    let total_tokens = match reported_total {
        Some(total) => total,
        None => match (input_tokens, output_tokens) {
            (Some(input), Some(output)) => input + output,
            _ => return None,
        },
    };
    let input_details = usage
        .get(if responses_format {
            "input_tokens_details"
        } else {
            "prompt_tokens_details"
        })
        .and_then(Value::as_object);
    let output_details = usage
        .get(if responses_format {
            "output_tokens_details"
        } else {
            "completion_tokens_details"
        })
        .and_then(Value::as_object);
    let cached_raw = input_details
        .and_then(|details| details.get("cached_tokens"))
        .and_then(token_count_option)
        .or_else(|| {
            if responses_format {
                None
            } else {
                usage
                    .get("prompt_cache_hit_tokens")
                    .and_then(token_count_option)
            }
        })
        .unwrap_or(0);
    let cached_input_tokens = cached_raw.min(input_tokens.unwrap_or(0));
    let resolved_input_tokens =
        input_tokens.unwrap_or((total_tokens - output_tokens.unwrap_or(0)).max(0));
    let resolved_output_tokens =
        output_tokens.unwrap_or((total_tokens - input_tokens.unwrap_or(0)).max(0));
    let reasoning_tokens = output_details
        .and_then(|details| details.get("reasoning_tokens"))
        .map(token_count_or_zero)
        .unwrap_or(0);

    let mut out = Map::new();
    out.insert(
        "inputTokens".into(),
        json_number(resolved_input_tokens as f64),
    );
    out.insert(
        "cachedInputTokens".into(),
        json_number(cached_input_tokens as f64),
    );
    out.insert(
        "outputTokens".into(),
        json_number(resolved_output_tokens as f64),
    );
    out.insert(
        "reasoningTokens".into(),
        json_number(reasoning_tokens as f64),
    );
    out.insert("totalTokens".into(), json_number(total_tokens as f64));
    Some(Value::Object(out))
}

pub struct UsageStore {
    directory: std::path::PathBuf,
    write_mutex: std::sync::Mutex<()>,
}

impl UsageStore {
    pub fn new(runtime_root: &std::path::Path) -> Self {
        Self {
            directory: runtime_root.join("usage"),
            write_mutex: std::sync::Mutex::new(()),
        }
    }

    pub fn directory(&self) -> &std::path::Path {
        &self.directory
    }

    pub fn record(&self, event: &Value) -> Result<Value, String> {
        let now_iso = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        self.record_with_now(event, &now_iso)
    }

    pub fn record_with_now(&self, event: &Value, now_iso: &str) -> Result<Value, String> {
        use std::io::Write;
        let entry = normalize_usage_event(event, now_iso)?;
        let time = entry
            .get("time")
            .and_then(Value::as_str)
            .ok_or_else(|| "normalized usage event is missing time".to_owned())?;
        let month = usage_file_month(time)
            .ok_or_else(|| "normalized usage event has invalid time".to_owned())?;
        let _guard = self
            .write_mutex
            .lock()
            .map_err(|_| "usage store lock poisoned".to_owned())?;
        std::fs::create_dir_all(&self.directory).map_err(|error| error.to_string())?;
        let path = self.directory.join(format!("{month}.jsonl"));
        let line = serde_json::to_string(&entry).map_err(|error| error.to_string())?;
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .map_err(|error| error.to_string())?;
        file.write_all(line.as_bytes())
            .map_err(|error| error.to_string())?;
        file.write_all(b"\n").map_err(|error| error.to_string())?;
        file.flush().map_err(|error| error.to_string())?;
        Ok(entry)
    }
}

pub fn estimate_usage_cost(usage: Option<&Value>, pricing: Option<&Value>) -> Option<Value> {
    let usage = usage?.as_object()?;
    let pricing = pricing?.as_object()?;
    let input_tokens = token_count_option(usage.get("inputTokens").unwrap_or(&Value::Null))?;
    let cached_input_tokens =
        token_count_option(usage.get("cachedInputTokens").unwrap_or(&Value::Null)).unwrap_or(0);
    let output_tokens = token_count_option(usage.get("outputTokens").unwrap_or(&Value::Null))?;
    let bounded_cached = cached_input_tokens.min(input_tokens);
    let regular_input = input_tokens - bounded_cached;
    let input_rate = pricing
        .get("inputPerMillion")
        .map(js_number)
        .filter(|value| value.is_finite())?;
    let output_rate = pricing
        .get("outputPerMillion")
        .map(js_number)
        .filter(|value| value.is_finite())?;
    let cached_rate = pricing
        .get("cachedInputPerMillion")
        .filter(|value| !value.is_null())
        .map(js_number)
        .filter(|value| value.is_finite())
        .unwrap_or(input_rate);
    let amount = (regular_input as f64 * input_rate
        + bounded_cached as f64 * cached_rate
        + output_tokens as f64 * output_rate)
        / 1_000_000.0;
    let rounded = (amount * 1e12).round() / 1e12;
    let mut out = Map::new();
    out.insert("amount".into(), json_number(rounded));
    out.insert(
        "currency".into(),
        Value::String(js_string(pricing.get("currency").unwrap_or(&Value::Null))),
    );
    out.insert("pricing".into(), Value::Object(pricing.clone()));
    Some(Value::Object(out))
}
