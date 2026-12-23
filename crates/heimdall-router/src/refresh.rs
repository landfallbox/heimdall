use heimdall_core::cache::{
    load_model_info_cache, load_pricing_cache, save_model_info_cache, save_pricing_cache,
};
use heimdall_core::logger::Logger;
use heimdall_core::model_info::{ModelInfoState, parse_remote_model_info};
use heimdall_core::pricing::{PricingState, validate_remote_pricing};
use heimdall_core::proxy::resolve_proxy_url;
use serde_json::{Map, Value};
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::sync::watch;

const PRICING_GIST_URL: &str = "https://gist.githubusercontent.com/landfallbox/873c8fad8addf29d8710e40cb68367b7/raw/pricing.json";
const MODEL_INFO_GIST_URL: &str = "https://gist.githubusercontent.com/landfallbox/582977b01446a164bf4ae98b1a46740d/raw/model-info.json";
const REFRESH_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const FETCH_TIMEOUT: Duration = Duration::from_secs(8);

fn resolve_remote_url(env_var: &str, default_url: &str) -> String {
    std::env::var(env_var)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| default_url.to_owned())
}

fn is_placeholder_value(value: &str) -> bool {
    let trimmed = value.trim();
    trimmed.is_empty() || trimmed.contains("REPLACE_WITH_")
}

fn build_client_for(target_url: &str) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().timeout(FETCH_TIMEOUT).no_proxy();
    if let Some(proxy_url) = resolve_proxy_url(target_url, None) {
        let proxy = reqwest::Proxy::all(&proxy_url).map_err(|error| error.to_string())?;
        builder = builder.proxy(proxy);
    }
    builder.build().map_err(|error| error.to_string())
}

async fn fetch_remote_json(
    url: &str,
    label: &str,
    validate: fn(&Value) -> Result<Value, String>,
) -> Result<Value, String> {
    let client = build_client_for(url)?;
    let response = client
        .get(url)
        .header("accept", "application/json")
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "{label} fetch failed with status {}",
            response.status().as_u16()
        ));
    }
    let value: Value = response.json().await.map_err(|error| error.to_string())?;
    validate(&value)
}

#[derive(Clone)]
pub struct CacheRefresher {
    pub data_dir: PathBuf,
    pub logger: Logger,
    pub pricing: Arc<RwLock<PricingState>>,
    pub model_info: Arc<RwLock<ModelInfoState>>,
}

fn log_data(entries: Vec<(&str, Value)>) -> Map<String, Value> {
    let mut map = Map::new();
    for (key, value) in entries {
        map.insert(key.to_owned(), value);
    }
    map
}

impl CacheRefresher {
    pub fn apply_caches(&self) {
        if let Some(cache) = load_pricing_cache(&self.data_dir) {
            let (applied, catalogs) = match self.pricing.write() {
                Ok(mut state) => state.apply_remote_pricing(&cache),
                Err(_) => return,
            };
            let updated_at = cache
                .get("updatedAt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            self.logger.info(
                "pricing_cache_applied",
                Some(&log_data(vec![
                    ("updatedAt", Value::String(updated_at)),
                    ("models", Value::Number(applied.into())),
                    ("catalogs", Value::String(catalogs.join(","))),
                ])),
            );
        }
        if let Some(cache) = load_model_info_cache(&self.data_dir) {
            let (applied, updated_at) = match self.model_info.write() {
                Ok(mut state) => state.apply_model_info(&cache),
                Err(_) => return,
            };
            self.logger.info(
                "model_info_cache_applied",
                Some(&log_data(vec![
                    ("updatedAt", Value::String(updated_at)),
                    ("models", Value::Number(applied.into())),
                ])),
            );
        }
    }

    pub async fn refresh_pricing_once(&self, url: Option<String>) {
        let url =
            url.unwrap_or_else(|| resolve_remote_url("HEIMDALL_PRICING_URL", PRICING_GIST_URL));
        let cache = load_pricing_cache(&self.data_dir);
        if is_placeholder_value(&url) {
            return;
        }
        let data = match fetch_remote_json(&url, "Pricing", validate_remote_pricing).await {
            Ok(data) => data,
            Err(error) => {
                self.logger.warn(
                    "pricing_remote_failed",
                    Some(&log_data(vec![("error", Value::String(error))])),
                );
                return;
            }
        };
        let cache_updated_at = cache
            .as_ref()
            .and_then(|cache| cache.get("updatedAt"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let remote_updated_at = data.get("updatedAt").and_then(Value::as_str).unwrap_or("");
        if !cache_updated_at.is_empty() && cache_updated_at >= remote_updated_at {
            return;
        }
        let (applied, catalogs) = match self.pricing.write() {
            Ok(mut state) => state.apply_remote_pricing(&data),
            Err(_) => return,
        };
        if let Err(error) = save_pricing_cache(&self.data_dir, &data) {
            self.logger.warn(
                "pricing_cache_save_failed",
                Some(&log_data(vec![("error", Value::String(error.to_string()))])),
            );
        }
        self.logger.info(
            "pricing_remote_updated",
            Some(&log_data(vec![
                ("updatedAt", Value::String(remote_updated_at.to_owned())),
                ("models", Value::Number(applied.into())),
                ("catalogs", Value::String(catalogs.join(","))),
            ])),
        );
    }

    pub async fn refresh_model_info_once(&self, url: Option<String>) {
        let url = url
            .unwrap_or_else(|| resolve_remote_url("HEIMDALL_MODEL_INFO_URL", MODEL_INFO_GIST_URL));
        let cache = load_model_info_cache(&self.data_dir);
        if is_placeholder_value(&url) {
            return;
        }
        let data = match fetch_remote_json(&url, "Model info", parse_remote_model_info).await {
            Ok(data) => data,
            Err(error) => {
                self.logger.warn(
                    "model_info_remote_failed",
                    Some(&log_data(vec![("error", Value::String(error))])),
                );
                return;
            }
        };
        let cache_updated_at = cache
            .as_ref()
            .and_then(|cache| cache.get("updatedAt"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let remote_updated_at = data.get("updatedAt").and_then(Value::as_str).unwrap_or("");
        if let Some(cache) = &cache {
            if cache_updated_at > remote_updated_at {
                return;
            }
            if cache_updated_at == remote_updated_at && cache.get("models") == data.get("models") {
                return;
            }
        }
        if let Err(error) = save_model_info_cache(&self.data_dir, &data) {
            self.logger.warn(
                "model_info_cache_save_failed",
                Some(&log_data(vec![("error", Value::String(error.to_string()))])),
            );
            return;
        }
        let (applied, _) = match self.model_info.write() {
            Ok(mut state) => state.apply_model_info(&data),
            Err(_) => return,
        };
        self.logger.info(
            "model_info_remote_updated",
            Some(&log_data(vec![
                ("updatedAt", Value::String(remote_updated_at.to_owned())),
                ("models", Value::Number(applied.into())),
            ])),
        );
    }

    pub fn start(self, shutdown: watch::Receiver<bool>) {
        let pricing_self = self.clone();
        let mut pricing_shutdown = shutdown.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(REFRESH_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = interval.tick() => {
                        pricing_self.refresh_pricing_once(None).await;
                    }
                    changed = pricing_shutdown.changed() => {
                        if changed.is_err() || *pricing_shutdown.borrow() {
                            break;
                        }
                    }
                }
            }
        });
        let model_info_self = self;
        let mut model_info_shutdown = shutdown;
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(REFRESH_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = interval.tick() => {
                        model_info_self.refresh_model_info_once(None).await;
                    }
                    changed = model_info_shutdown.changed() => {
                        if changed.is_err() || *model_info_shutdown.borrow() {
                            break;
                        }
                    }
                }
            }
        });
    }
}
