use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::time::{Duration, Instant, SystemTime};

const FAILURE_THRESHOLD: u32 = 2;
const BASE_EJECTION_MS: u128 = 10_000;
const MAX_EJECTION_MS: u128 = 60_000;

#[derive(Debug, Clone)]
pub struct CircuitState {
    pub consecutive_failures: u32,
    pub ejection_count: u32,
    pub open_until: Option<Instant>,
    pub probe_in_flight: bool,
}

#[derive(Debug, Clone)]
pub struct CircuitPermission {
    pub key: String,
    pub probe: bool,
    pub forced: bool,
}

#[derive(Debug, Clone)]
pub struct CircuitCandidate {
    pub vendor: Value,
    pub forced: bool,
}

#[derive(Debug, Clone)]
pub struct CircuitSnapshot {
    pub state: &'static str,
    pub consecutive_failures: u32,
    pub ejection_count: u32,
    pub retry_at: String,
    pub probe_in_flight: bool,
}

impl CircuitSnapshot {
    pub fn to_json(&self) -> Value {
        let mut map = Map::new();
        map.insert("state".into(), Value::String(self.state.into()));
        map.insert(
            "consecutiveFailures".into(),
            Value::Number(self.consecutive_failures.into()),
        );
        map.insert(
            "ejectionCount".into(),
            Value::Number(self.ejection_count.into()),
        );
        map.insert("retryAt".into(), Value::String(self.retry_at.clone()));
        map.insert("probeInFlight".into(), Value::Bool(self.probe_in_flight));
        Value::Object(map)
    }
}

fn iso_from_now_plus(duration_ms: u128) -> String {
    let target = SystemTime::now() + Duration::from_millis(duration_ms as u64);
    let datetime: DateTime<Utc> = target.into();
    datetime.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub struct VendorCircuitBreaker {
    failure_threshold: u32,
    base_ejection_ms: u128,
    max_ejection_ms: u128,
    states: HashMap<String, CircuitState>,
}

impl Default for VendorCircuitBreaker {
    fn default() -> Self {
        Self::new()
    }
}

impl VendorCircuitBreaker {
    pub fn new() -> Self {
        Self {
            failure_threshold: FAILURE_THRESHOLD,
            base_ejection_ms: BASE_EJECTION_MS,
            max_ejection_ms: MAX_EJECTION_MS,
            states: HashMap::new(),
        }
    }

    fn key(vendor: &Value, model_id: &str) -> String {
        let priority = vendor
            .get("priority")
            .and_then(Value::as_i64)
            .map(|value| value.to_string())
            .unwrap_or_else(|| "null".to_owned());
        let name = vendor.get("name").and_then(Value::as_str).unwrap_or("");
        let base_url = vendor.get("baseUrl").and_then(Value::as_str).unwrap_or("");
        format!("[{priority},\"{name}\",\"{base_url}\",\"{model_id}\"]")
    }

    fn is_available(&self, vendor: &Value, model_id: &str, now: Instant) -> bool {
        match self.states.get(&Self::key(vendor, model_id)) {
            None => true,
            Some(state) => {
                let is_open = state.open_until.is_some_and(|until| until > now);
                !is_open && !state.probe_in_flight
            }
        }
    }

    pub fn candidates(&self, vendors: &[Value], model_id: &str) -> Vec<CircuitCandidate> {
        let now = Instant::now();
        let available: Vec<CircuitCandidate> = vendors
            .iter()
            .filter(|vendor| self.is_available(vendor, model_id, now))
            .map(|vendor| CircuitCandidate {
                vendor: vendor.clone(),
                forced: false,
            })
            .collect();
        if !available.is_empty() {
            return available;
        }
        let mut forced: Option<(Instant, usize, Value, bool)> = None;
        for (index, vendor) in vendors.iter().enumerate() {
            let Some(state) = self.states.get(&Self::key(vendor, model_id)) else {
                continue;
            };
            let Some(open_until) = state.open_until else {
                continue;
            };
            let replace = match &forced {
                None => true,
                Some((best_until, best_index, _, _)) => {
                    open_until < *best_until || (open_until == *best_until && index < *best_index)
                }
            };
            if replace {
                forced = Some((open_until, index, vendor.clone(), state.probe_in_flight));
            }
        }
        match forced {
            Some((_, _, vendor, false)) => vec![CircuitCandidate {
                vendor,
                forced: true,
            }],
            _ => vec![],
        }
    }

    pub fn acquire(
        &mut self,
        vendor: &Value,
        model_id: &str,
        forced: bool,
    ) -> Option<CircuitPermission> {
        let key = Self::key(vendor, model_id);
        let now = Instant::now();
        let state = self.states.entry(key.clone()).or_insert(CircuitState {
            consecutive_failures: 0,
            ejection_count: 0,
            open_until: None,
            probe_in_flight: false,
        });
        if state.open_until.is_none() {
            return Some(CircuitPermission {
                key,
                probe: false,
                forced: false,
            });
        }
        if state.probe_in_flight || (state.open_until.is_some_and(|until| until > now) && !forced) {
            return None;
        }
        state.probe_in_flight = true;
        Some(CircuitPermission {
            key,
            probe: true,
            forced,
        })
    }

    pub fn record_failure(
        &mut self,
        permission: &CircuitPermission,
    ) -> (bool, Option<u32>, Option<u128>, Option<u32>, Option<String>) {
        let Some(state) = self.states.get_mut(&permission.key) else {
            return (false, None, None, None, None);
        };
        state.probe_in_flight = false;
        state.consecutive_failures += 1;
        if !permission.probe && state.consecutive_failures < self.failure_threshold {
            return (false, Some(state.consecutive_failures), None, None, None);
        }
        state.ejection_count += 1;
        state.consecutive_failures = 0;
        let duration =
            (self.base_ejection_ms * state.ejection_count as u128).min(self.max_ejection_ms);
        state.open_until = Some(Instant::now() + Duration::from_millis(duration as u64));
        let retry_at = iso_from_now_plus(duration);
        (
            true,
            None,
            Some(duration),
            Some(state.ejection_count),
            Some(retry_at),
        )
    }

    pub fn record_success(&mut self, permission: &CircuitPermission) -> (bool, Option<u32>) {
        let Some(state) = self.states.get_mut(&permission.key) else {
            return (false, None);
        };
        let was_open = state.open_until.is_some();
        state.consecutive_failures = 0;
        state.open_until = None;
        state.probe_in_flight = false;
        state.ejection_count = state.ejection_count.saturating_sub(1);
        (was_open, Some(state.ejection_count))
    }

    pub fn release(&mut self, permission: &CircuitPermission) {
        if let Some(state) = self.states.get_mut(&permission.key)
            && permission.probe
        {
            state.probe_in_flight = false;
        }
    }

    pub fn snapshot(&self, vendor: &Value, model_id: &str) -> CircuitSnapshot {
        let now = Instant::now();
        let key = Self::key(vendor, model_id);
        let state = self.states.get(&key);
        let open_until = state.and_then(|state| state.open_until);
        let status = match open_until {
            None => "closed",
            Some(until) if until > now => "open",
            Some(_) => "half-open",
        };
        let retry_at = if status == "open" {
            open_until
                .map(|until| {
                    let now_system = SystemTime::now();
                    let remaining = until.duration_since(now);
                    let target = now_system + remaining;
                    let datetime: DateTime<Utc> = target.into();
                    datetime.to_rfc3339_opts(SecondsFormat::Millis, true)
                })
                .unwrap_or_default()
        } else {
            String::new()
        };
        CircuitSnapshot {
            state: status,
            consecutive_failures: state.map(|state| state.consecutive_failures).unwrap_or(0),
            ejection_count: state.map(|state| state.ejection_count).unwrap_or(0),
            retry_at,
            probe_in_flight: state.map(|state| state.probe_in_flight).unwrap_or(false),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn vendor(name: &str, priority: i64) -> Value {
        json!({"name": name, "baseUrl": "https://example.com/v1", "priority": priority})
    }

    #[test]
    fn opens_on_threshold_and_recovers_on_success() {
        let mut breaker = VendorCircuitBreaker::new();
        let v = vendor("A", 0);
        let p1 = breaker.acquire(&v, "m", false).unwrap();
        let (opened, _, _, _, _) = breaker.record_failure(&p1);
        assert!(!opened);
        let p2 = breaker.acquire(&v, "m", false).unwrap();
        let (opened, _, duration, count, _) = breaker.record_failure(&p2);
        assert!(opened);
        assert_eq!(duration, Some(10_000));
        assert_eq!(count, Some(1));
        assert_eq!(breaker.snapshot(&v, "m").state, "open");

        assert!(breaker.acquire(&v, "m", false).is_none());
        let p3 = breaker.acquire(&v, "m", true).unwrap();
        assert!(p3.probe && p3.forced);
        let (closed, count) = breaker.record_success(&p3);
        assert!(closed);
        assert_eq!(count, Some(0));
        assert_eq!(breaker.snapshot(&v, "m").state, "closed");
    }

    #[test]
    fn forced_probe_selects_earliest_open_and_blocks_inflight_probe() {
        let mut breaker = VendorCircuitBreaker::new();
        let a = vendor("A", 0);
        let b = vendor("B", 1);
        for v in [&a, &b] {
            for _ in 0..2 {
                let p = breaker.acquire(v, "m", false).unwrap();
                breaker.record_failure(&p);
            }
        }
        // With all circuits open and no in-flight probe, candidates returns the
        // earliest-expiring one as a forced probe.
        let candidates = breaker.candidates(&[a.clone(), b.clone()], "m");
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].vendor["name"], json!("A"));
        assert!(candidates[0].forced);
        let forced = breaker.acquire(&a, "m", true).unwrap();
        assert!(forced.probe && forced.forced);
        // An in-flight probe blocks a second acquire for the same key.
        assert!(breaker.acquire(&a, "m", false).is_none());
        breaker.release(&forced);
        assert!(breaker.acquire(&a, "m", true).is_some());
    }
}
