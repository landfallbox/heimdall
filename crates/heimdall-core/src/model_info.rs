use crate::config::is_plain_object;
use serde_json::Value;

pub const REASONING_EFFORT_LEVELS: [&str; 6] = ["none", "low", "medium", "high", "xhigh", "max"];

const NOISE_WORDS: [&str; 19] = [
    "pricing",
    "overview",
    "documentation",
    "learn-more",
    "contact-us",
    "tokens",
    "input",
    "output",
    "tier",
    "model",
    "models",
    "docs",
    "help",
    "support",
    "faq",
    "terms",
    "privacy",
    "features",
    "solutions",
];

pub fn is_valid_model_id(value: &Value) -> bool {
    let Some(id) = value.as_str() else {
        return false;
    };
    if id.trim() != id {
        return false;
    }
    let length = id.chars().count();
    if !(2..=64).contains(&length) {
        return false;
    }
    if !id
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | ':' | '/' | '-'))
    {
        return false;
    }
    let lower = id.to_lowercase();
    !NOISE_WORDS.contains(&lower.as_str())
}

fn is_non_empty_string(value: &Value) -> bool {
    value.as_str().is_some_and(|text| !text.is_empty())
}

fn is_integer_in_range(value: &Value, min: f64, max: f64) -> bool {
    value.as_f64().is_some_and(|number| {
        number.is_finite() && number.fract() == 0.0 && number >= min && number <= max
    })
}

/// Validates `remoteModelInfoSchema` and returns the original object unchanged
/// (callers that need stripping can deserialize into their own types).
pub fn parse_remote_model_info(value: &Value) -> Result<Value, String> {
    let mut issues: Vec<String> = Vec::new();
    let Some(root) = value.as_object() else {
        return Err("Invalid remote model info data: value: expected object".into());
    };
    if !root
        .get("schemaVersion")
        .and_then(Value::as_f64)
        .is_some_and(|version| version == 1.0)
    {
        issues.push("schemaVersion: expected 1".into());
    }
    if !root.get("updatedAt").is_some_and(is_non_empty_string) {
        issues.push("updatedAt: expected non-empty string".into());
    }
    match root.get("models") {
        Some(Value::Object(models)) => {
            for (model_id, entry) in models {
                if !is_valid_model_id(&Value::String(model_id.clone())) {
                    issues.push(format!("models.{model_id}: Invalid model ID"));
                }
                validate_entry(entry, &format!("models.{model_id}"), &mut issues);
            }
        }
        _ => issues.push("models: expected object".into()),
    }
    if issues.is_empty() {
        Ok(value.clone())
    } else {
        Err(format!(
            "Invalid remote model info data: {}",
            issues.join("; ")
        ))
    }
}

fn validate_entry(entry: &Value, path: &str, issues: &mut Vec<String>) {
    let Some(object) = entry.as_object() else {
        issues.push(format!("{path}: expected object"));
        return;
    };
    for key in object.keys() {
        match key.as_str() {
            "displayName"
            | "contextWindow"
            | "maxOutputTokens"
            | "capabilities"
            | "supportsReasoningEffort"
            | "retired" => {}
            _ => issues.push(format!("{path}.{key}: Unrecognized key")),
        }
    }
    if let Some(display_name) = object.get("displayName")
        && !is_non_empty_string(display_name)
    {
        issues.push(format!("{path}.displayName: expected non-empty string"));
    }
    if let Some(context_window) = object.get("contextWindow")
        && !is_integer_in_range(context_window, 1000.0, 10_000_000.0)
    {
        issues.push(format!("{path}.contextWindow: expected integer in range"));
    }
    if let Some(max_output) = object.get("maxOutputTokens")
        && !is_integer_in_range(max_output, 1.0, f64::MAX)
    {
        issues.push(format!("{path}.maxOutputTokens: expected positive integer"));
    }
    if let Some(capabilities) = object.get("capabilities") {
        match capabilities.as_object() {
            Some(caps) => {
                for key in caps.keys() {
                    if !matches!(key.as_str(), "toolCalling" | "vision" | "thinking") {
                        issues.push(format!("{path}.capabilities.{key}: Unrecognized key"));
                    }
                }
                for key in ["toolCalling", "vision", "thinking"] {
                    if let Some(value) = caps.get(key)
                        && !value.is_boolean()
                    {
                        issues.push(format!("{path}.capabilities.{key}: expected boolean"));
                    }
                }
            }
            None => issues.push(format!("{path}.capabilities: expected object")),
        }
    }
    if let Some(efforts) = object.get("supportsReasoningEffort") {
        match efforts.as_array() {
            Some(items) if !items.is_empty() => {
                for (index, item) in items.iter().enumerate() {
                    let valid = item
                        .as_str()
                        .is_some_and(|level| REASONING_EFFORT_LEVELS.contains(&level));
                    if !valid {
                        issues.push(format!(
                            "{path}.supportsReasoningEffort.{index}: Invalid reasoning effort level"
                        ));
                    }
                }
            }
            _ => issues.push(format!(
                "{path}.supportsReasoningEffort: expected non-empty array"
            )),
        }
    }
    if let Some(retired) = object.get("retired")
        && !retired.is_boolean()
    {
        issues.push(format!("{path}.retired: expected boolean"));
    }
}

pub fn model_info_updated_at(value: &Value) -> Option<&str> {
    if is_plain_object(value) {
        value.get("updatedAt").and_then(Value::as_str)
    } else {
        None
    }
}

#[derive(Clone)]
pub struct ModelInfoState {
    pub updated_at: String,
    pub models: serde_json::Map<String, Value>,
}

impl ModelInfoState {
    pub fn builtin() -> Self {
        let data: Value = serde_json::from_str(include_str!("../../../data/model-info.json"))
            .expect("bundled model info json");
        let mut models = serde_json::Map::new();
        if let Some(entries) = data.get("models").and_then(Value::as_object) {
            for (id, entry) in entries {
                if entry.is_object() {
                    models.insert(id.clone(), entry.clone());
                }
            }
        }
        Self {
            updated_at: data
                .get("updatedAt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            models,
        }
    }

    fn find_model_info(&self, key: &str) -> Option<Value> {
        if let Some(entry) = self
            .models
            .get(key)
            .or_else(|| self.models.get(&key.to_lowercase()))
            && entry.is_object()
        {
            return Some(entry.clone());
        }
        let normalized = key.to_lowercase().replace('.', "-");
        for (id, candidate) in &self.models {
            if id.to_lowercase().replace('.', "-") == normalized {
                return if candidate.is_object() {
                    Some(candidate.clone())
                } else {
                    None
                };
            }
        }
        None
    }

    pub fn get_model_info(&self, model_id: &str) -> Option<Value> {
        let key = model_id.trim();
        if key.is_empty() {
            return None;
        }
        if let Some(entry) = self.find_model_info(key) {
            return Some(entry);
        }
        let base_key = crate::pricing::strip_model_snapshot_suffix(key);
        if base_key != key {
            self.find_model_info(&base_key)
        } else {
            None
        }
    }

    pub fn updated_at(&self) -> &str {
        &self.updated_at
    }

    pub fn apply_model_info(&mut self, data: &Value) -> (usize, String) {
        let mut applied = 0usize;
        let Some(object) = data.as_object() else {
            return (0, self.updated_at.clone());
        };
        let incoming = object
            .get("updatedAt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        if !incoming.is_empty() && incoming < self.updated_at {
            return (0, self.updated_at.clone());
        }
        if !incoming.is_empty() {
            self.updated_at = incoming;
        }
        if let Some(entries) = object.get("models").and_then(Value::as_object) {
            for (id, entry) in entries {
                if id.is_empty() || !entry.is_object() {
                    continue;
                }
                let current = self.models.get(id).and_then(Value::as_object).cloned();
                let incoming_map = entry.as_object().cloned().unwrap_or_default();
                let mut next = current.clone().unwrap_or_default();
                for (key, value) in &incoming_map {
                    next.insert(key.clone(), value.clone());
                }
                if let Some(incoming_caps) =
                    incoming_map.get("capabilities").and_then(Value::as_object)
                    && let Some(current_caps) = current
                        .as_ref()
                        .and_then(|map| map.get("capabilities"))
                        .and_then(Value::as_object)
                {
                    let mut merged_caps = current_caps.clone();
                    for (key, value) in incoming_caps {
                        merged_caps.insert(key.clone(), value.clone());
                    }
                    next.insert("capabilities".into(), Value::Object(merged_caps));
                }
                self.models.insert(id.clone(), Value::Object(next));
                applied += 1;
            }
        }
        (applied, self.updated_at.clone())
    }
}
