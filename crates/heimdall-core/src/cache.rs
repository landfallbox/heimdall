use crate::atomic_fs::write_json_pretty_atomic;
use crate::model_info::parse_remote_model_info;
use crate::pricing::validate_remote_pricing;
use serde_json::Value;
use std::fs;
use std::path::Path;

pub const PRICING_CACHE_FILENAME: &str = "pricing-cache.json";
pub const MODEL_INFO_CACHE_FILENAME: &str = "model-info-cache.json";

fn read_and_validate(
    path: &Path,
    validate: impl FnOnce(&Value) -> Result<Value, String>,
) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    let parsed: Value = serde_json::from_str(&text).ok()?;
    validate(&parsed).ok()
}

pub fn load_pricing_cache(data_dir: &Path) -> Option<Value> {
    read_and_validate(
        &data_dir.join(PRICING_CACHE_FILENAME),
        validate_remote_pricing,
    )
}

pub fn save_pricing_cache(data_dir: &Path, data: &Value) -> std::io::Result<()> {
    write_json_pretty_atomic(&data_dir.join(PRICING_CACHE_FILENAME), data, true)
}

pub fn load_model_info_cache(data_dir: &Path) -> Option<Value> {
    read_and_validate(
        &data_dir.join(MODEL_INFO_CACHE_FILENAME),
        parse_remote_model_info,
    )
}

pub fn save_model_info_cache(data_dir: &Path, data: &Value) -> std::io::Result<()> {
    write_json_pretty_atomic(&data_dir.join(MODEL_INFO_CACHE_FILENAME), data, true)
}
