use crate::config::{js_number, js_string, js_truthy, json_number};
use crate::model_info::is_valid_model_id;
use chrono::{DateTime, Timelike, Utc};
use serde_json::{Map, Value};

pub const PRICING_CATALOG_KEYS: [&str; 14] = [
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

const DEEPSEEK_PEAK_HOURS: [(u32, u32); 2] = [(1, 4), (6, 10)];

fn is_preset_mode(value: &str) -> bool {
    PRICING_CATALOG_KEYS.contains(&value)
}

pub fn strip_model_snapshot_suffix(model_id: &str) -> String {
    if let Some(index) = model_id.rfind('-') {
        let suffix = &model_id[index + 1..];
        if suffix.len() == 10
            && suffix.as_bytes().get(4) == Some(&b'-')
            && suffix
                .bytes()
                .enumerate()
                .all(|(i, byte)| i == 4 || byte.is_ascii_digit())
        {
            return model_id[..index].to_owned();
        }
        if suffix.len() == 4 && suffix.bytes().all(|byte| byte.is_ascii_digit()) {
            let month: u32 = suffix[0..2].parse().unwrap_or(0);
            let day: u32 = suffix[2..4].parse().unwrap_or(0);
            if (1..=12).contains(&month) && (1..=31).contains(&day) {
                return model_id[..index].to_owned();
            }
        }
    }
    model_id.to_owned()
}

pub fn is_peak_hour(now: DateTime<Utc>, peak_hours: &[(u32, u32)]) -> bool {
    let hour = now.hour();
    peak_hours
        .iter()
        .any(|(start, end)| hour >= *start && hour < *end)
}

fn catalog_peak_hours(key: &str) -> Option<Vec<(u32, u32)>> {
    if key == "deepseek" {
        Some(DEEPSEEK_PEAK_HOURS.to_vec())
    } else {
        None
    }
}

fn find_catalog_price_model(models: &Map<String, Value>, value: &str) -> Option<String> {
    let model = value.trim().to_lowercase();
    if models.contains_key(&model) {
        return Some(model);
    }
    let base_model = strip_model_snapshot_suffix(&model);
    if models.contains_key(&base_model) {
        return Some(base_model);
    }
    let normalized = model.replace('.', "-");
    let normalized_base = base_model.replace('.', "-");
    for key in models.keys() {
        let key_normalized = key.to_lowercase().replace('.', "-");
        if key_normalized == normalized || key_normalized == normalized_base {
            return Some(key.clone());
        }
    }
    None
}

fn normalize_custom_pricing(value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    if object.get("mode").and_then(Value::as_str) != Some("custom") {
        return None;
    }
    let nonnegative = |value: &Value| -> Option<f64> {
        let number = js_number(value);
        if number.is_finite() && number >= 0.0 {
            Some(number)
        } else {
            None
        }
    };
    let input = nonnegative(object.get("inputPerMillion")?)?;
    let output = nonnegative(object.get("outputPerMillion")?)?;
    let cached_value = object.get("cachedInputPerMillion");
    let cached = match cached_value {
        None | Some(Value::Null) => Value::Null,
        Some(value) => json_number(nonnegative(value)?),
    };
    let currency_raw = match object.get("currency") {
        Some(value) if js_truthy(value) => js_string(value),
        _ => "USD".to_owned(),
    }
    .trim()
    .to_uppercase();
    let currency = if currency_raw.is_empty() {
        "USD".to_owned()
    } else {
        currency_raw
    };
    let mut out = Map::new();
    out.insert("currency".into(), Value::String(currency));
    out.insert("inputPerMillion".into(), json_number(input));
    out.insert("cachedInputPerMillion".into(), cached);
    out.insert("outputPerMillion".into(), json_number(output));
    Some(Value::Object(out))
}

#[derive(Clone)]
pub struct PricingState {
    catalogs: Map<String, Value>,
}

impl PricingState {
    pub fn builtin() -> Self {
        let data: Value = serde_json::from_str(include_str!("../../../data/pricing.json"))
            .expect("bundled pricing json");
        let source_catalogs = data
            .get("catalogs")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let mut catalogs = Map::new();
        for key in PRICING_CATALOG_KEYS {
            let Some(entry) = source_catalogs.get(key).and_then(Value::as_object) else {
                panic!("Bundled pricing data is incomplete for catalog {key}");
            };
            let source_url = entry
                .get("sourceUrl")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .unwrap_or_else(|| panic!("Bundled pricing data missing sourceUrl for {key}"));
            let updated_at = entry
                .get("updatedAt")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .unwrap_or_else(|| panic!("Bundled pricing data missing updatedAt for {key}"));
            let models = entry
                .get("models")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let mut catalog = Map::new();
            catalog.insert("sourceUrl".into(), Value::String(source_url.to_owned()));
            catalog.insert("updatedAt".into(), Value::String(updated_at.to_owned()));
            catalog.insert("models".into(), Value::Object(models));
            catalogs.insert(key.to_owned(), Value::Object(catalog));
        }
        Self { catalogs }
    }

    pub fn apply_remote_pricing(&mut self, data: &Value) -> (usize, Vec<String>) {
        let mut applied = 0usize;
        let mut changed: Vec<String> = Vec::new();
        let Some(entries) = data.get("catalogs").and_then(Value::as_object) else {
            return (0, changed);
        };
        for (key, entry) in entries {
            let Some(catalog) = self.catalogs.get_mut(key).and_then(Value::as_object_mut) else {
                continue;
            };
            let Some(entry) = entry.as_object() else {
                continue;
            };
            let mut catalog_changed = false;
            if let Some(source_url) = entry.get("sourceUrl").and_then(Value::as_str) {
                let trimmed = source_url.trim();
                if !trimmed.is_empty() {
                    catalog.insert("sourceUrl".into(), Value::String(trimmed.to_owned()));
                    catalog_changed = true;
                }
            }
            if let Some(updated_at) = entry.get("updatedAt").and_then(Value::as_str) {
                let trimmed = updated_at.trim();
                if !trimmed.is_empty() {
                    catalog.insert("updatedAt".into(), Value::String(trimmed.to_owned()));
                    catalog_changed = true;
                }
            }
            if let Some(remote_models) = entry.get("models").and_then(Value::as_object) {
                let models = remote_models
                    .iter()
                    .filter(|(_, pricing)| pricing.is_object())
                    .count();
                if models > 0 {
                    let catalog_models = catalog
                        .entry("models".to_owned())
                        .or_insert_with(|| Value::Object(Map::new()));
                    if let Value::Object(existing) = catalog_models {
                        for (model, pricing) in remote_models {
                            if pricing.is_object() {
                                existing.insert(model.clone(), pricing.clone());
                            }
                        }
                    }
                    applied += models;
                    catalog_changed = true;
                }
            }
            if catalog_changed {
                changed.push(key.clone());
            }
        }
        (applied, changed)
    }

    pub fn resolve_model_pricing(
        &self,
        model: &str,
        pricing_config: Option<&Value>,
        now: DateTime<Utc>,
    ) -> Option<Value> {
        if let Some(config) = pricing_config
            && let Some(custom) = normalize_custom_pricing(config)
        {
            let mut out = custom.as_object().cloned().unwrap_or_default();
            out.insert("source".into(), Value::String("custom".into()));
            out.insert("sourceModel".into(), Value::String(model.trim().to_owned()));
            out.insert("updatedAt".into(), Value::Null);
            return Some(Value::Object(out));
        }
        let catalog_key = pricing_config
            .and_then(|config| config.get("mode"))
            .and_then(Value::as_str)
            .filter(|mode| is_preset_mode(mode))
            .unwrap_or("openai");
        let catalog = self.catalogs.get(catalog_key)?.as_object()?;
        let models = catalog.get("models")?.as_object()?;
        let source_model = find_catalog_price_model(models, model)?;
        let entry = models.get(&source_model).and_then(Value::as_object)?;
        let peak_hours = catalog_peak_hours(catalog_key);
        let (card, pricing): (Option<&str>, Value) = if let Some(peak_hours) = peak_hours.as_deref()
            && entry.get("peak").is_some_and(Value::is_object)
            && entry.get("offPeak").is_some_and(Value::is_object)
        {
            if is_peak_hour(now, peak_hours) {
                (Some("peak"), entry["peak"].clone())
            } else {
                (Some("off-peak"), entry["offPeak"].clone())
            }
        } else if entry.get("pricing").is_some_and(Value::is_object) {
            (None, entry["pricing"].clone())
        } else {
            (None, Value::Object(entry.clone()))
        };
        let mut out = pricing.as_object().cloned().unwrap_or_default();
        out.insert("source".into(), Value::String(catalog_key.to_owned()));
        out.insert("sourceModel".into(), Value::String(source_model));
        out.insert(
            "updatedAt".into(),
            catalog
                .get("updatedAt")
                .cloned()
                .unwrap_or_else(|| Value::String(String::new())),
        );
        if let Some(card) = card {
            out.insert("card".into(), Value::String(card.to_owned()));
        }
        Some(Value::Object(out))
    }

    pub fn model_count(&self, key: &str) -> usize {
        self.catalogs
            .get(key)
            .and_then(|catalog| catalog.get("models"))
            .and_then(Value::as_object)
            .map(Map::len)
            .unwrap_or(0)
    }

    pub fn catalog_keys(&self) -> Vec<String> {
        self.catalogs.keys().cloned().collect()
    }
}

fn is_non_empty_string(value: &Value) -> bool {
    value.as_str().is_some_and(|text| !text.is_empty())
}

fn is_nonnegative_number(value: &Value) -> bool {
    value
        .as_f64()
        .is_some_and(|number| number.is_finite() && number >= 0.0)
}

fn validate_pricing(value: &Value) -> Result<(), String> {
    let Some(object) = value.as_object() else {
        return Err("expected object".into());
    };
    if !object.get("currency").is_some_and(is_non_empty_string) {
        return Err("currency: expected non-empty string".into());
    }
    for key in ["inputPerMillion", "outputPerMillion"] {
        if !object.get(key).is_some_and(is_nonnegative_number) {
            return Err(format!("{key}: expected nonnegative number"));
        }
    }
    match object.get("cachedInputPerMillion") {
        Some(Value::Null) => {}
        Some(value) if is_nonnegative_number(value) => {}
        _ => return Err("cachedInputPerMillion: expected nonnegative number or null".into()),
    }
    Ok(())
}

fn validate_rate_card(value: &Value) -> Result<(), String> {
    let Some(object) = value.as_object() else {
        return Err("expected object".into());
    };
    validate_pricing(object.get("peak").ok_or("peak: required")?)?;
    validate_pricing(object.get("offPeak").ok_or("offPeak: required")?)?;
    Ok(())
}

fn validate_tier(value: &Value) -> Result<(), String> {
    let Some(object) = value.as_object() else {
        return Err("expected object".into());
    };
    if !object.get("condition").is_some_and(is_non_empty_string) {
        return Err("condition: expected non-empty string".into());
    }
    if let Some(note) = object.get("note")
        && !is_non_empty_string(note)
    {
        return Err("note: expected non-empty string".into());
    }
    for key in ["inputPerMillion", "outputPerMillion"] {
        if !object.get(key).is_some_and(is_nonnegative_number) {
            return Err(format!("{key}: expected nonnegative number"));
        }
    }
    match object.get("cachedInputPerMillion") {
        None | Some(Value::Null) => {}
        Some(value) if is_nonnegative_number(value) => {}
        _ => return Err("cachedInputPerMillion: expected nonnegative number or null".into()),
    }
    if let Some(is_base) = object.get("isBase")
        && !is_base.is_boolean()
    {
        return Err("isBase: expected boolean".into());
    }
    Ok(())
}

fn validate_tiered_pricing(value: &Value) -> Result<(), String> {
    let Some(object) = value.as_object() else {
        return Err("expected object".into());
    };
    validate_pricing(object.get("pricing").ok_or("pricing: required")?)?;
    let Some(tiers) = object.get("tiers").and_then(Value::as_array) else {
        return Err("tiers: expected array".into());
    };
    if tiers.is_empty() {
        return Err("tiers: expected at least one tier".into());
    }
    for tier in tiers {
        validate_tier(tier)?;
    }
    Ok(())
}

fn validate_catalog_entry(value: &Value) -> Result<(), String> {
    let Some(object) = value.as_object() else {
        return Err("expected object".into());
    };
    if let Some(source_url) = object.get("sourceUrl")
        && !is_non_empty_string(source_url)
    {
        return Err("sourceUrl: expected non-empty string".into());
    }
    if let Some(updated_at) = object.get("updatedAt")
        && !is_non_empty_string(updated_at)
    {
        return Err("updatedAt: expected non-empty string".into());
    }
    let Some(models) = object.get("models").and_then(Value::as_object) else {
        return Err("models: expected object".into());
    };
    for (model_id, entry) in models {
        if !is_valid_model_id(&Value::String(model_id.clone())) {
            return Err(format!("models.{model_id}: Invalid model ID"));
        }
        let rate_card = validate_rate_card(entry).is_ok();
        let tiered = validate_tiered_pricing(entry).is_ok();
        let pricing = validate_pricing(entry).is_ok();
        if !rate_card && !tiered && !pricing {
            return Err(format!("models.{model_id}: invalid pricing entry"));
        }
    }
    Ok(())
}

/// Validates `remotePricingSchema` while preserving the original object
/// (including extra fields kept for legacy clients).
pub fn validate_remote_pricing(value: &Value) -> Result<Value, String> {
    let Some(root) = value.as_object() else {
        return Err("Invalid remote pricing data: value: expected object".into());
    };
    if !root
        .get("schemaVersion")
        .and_then(Value::as_f64)
        .is_some_and(|version| version == 1.0)
    {
        return Err("Invalid remote pricing data: schemaVersion: expected 1".into());
    }
    if !root.get("updatedAt").is_some_and(is_non_empty_string) {
        return Err("Invalid remote pricing data: updatedAt: expected non-empty string".into());
    }
    let Some(catalogs) = root.get("catalogs").and_then(Value::as_object) else {
        return Err("Invalid remote pricing data: catalogs: expected object".into());
    };
    for (catalog_key, entry) in catalogs {
        validate_catalog_entry(entry).map_err(|error| {
            format!("Invalid remote pricing data: catalogs.{catalog_key}: {error}")
        })?;
    }
    Ok(value.clone())
}
