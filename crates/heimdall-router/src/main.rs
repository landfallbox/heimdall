mod circuit_breaker;
mod refresh;
mod server;

use heimdall_core::config::runtime_config_revision;
use heimdall_core::control::{MainToRouter, RouterToMain};
use heimdall_core::inbox::SessionStore;
use heimdall_core::logger::Logger;
use heimdall_core::model_info::ModelInfoState;
use heimdall_core::pricing::PricingState;
use heimdall_core::runtime_config::{load_runtime_config_from_env, runtime_root_from_env};
use heimdall_core::usage::UsageStore;
use refresh::CacheRefresher;
use serde_json::{Map, Value};
use server::{AppState, RuntimeState, handle_request, reload_config, spawn_config_watcher};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex as AsyncMutex, watch};

async fn write_control(writer: &Arc<AsyncMutex<tokio::io::Stdout>>, message: &RouterToMain) {
    let line = message.to_line();
    let mut guard = writer.lock().await;
    let _ = guard.write_all(line.as_bytes()).await;
    let _ = guard.write_all(b"\n").await;
    let _ = guard.flush().await;
}

fn log_reason(state: &Arc<AppState>, reason: &str) {
    let mut data = Map::new();
    data.insert("reason".into(), Value::String(reason.to_owned()));
    state.logger.info("router_stopping", Some(&data));
}

#[tokio::main]
async fn main() {
    let env: HashMap<String, String> = std::env::vars().collect();
    let config_path = env
        .get("ROUTER_CONFIG")
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join("config.json")
        });
    let data_dir = runtime_root_from_env(&env);
    let config = match load_runtime_config_from_env(&config_path, &env) {
        Ok(config) => config,
        Err(error) => {
            eprintln!("Failed to load router config: {error}");
            std::process::exit(1);
        }
    };
    let logger = Logger::new(&data_dir);
    let pricing = Arc::new(RwLock::new(PricingState::builtin()));
    let model_info = Arc::new(RwLock::new(ModelInfoState::builtin()));
    let usage_store = UsageStore::new(&data_dir);
    let inbox_store = SessionStore::new(&data_dir);
    let (control_tx, mut control_rx) = tokio::sync::mpsc::unbounded_channel::<RouterToMain>();
    let initial_revision = runtime_config_revision(&config).unwrap_or_default();
    let runtime_state = RuntimeState {
        config,
        config_revision: initial_revision,
        restart_fields: vec![],
        circuit_breaker: Arc::new(Mutex::new(circuit_breaker::VendorCircuitBreaker::new())),
    };
    let state = Arc::new(AppState {
        config_path: config_path.clone(),
        env: env.clone(),
        runtime: RwLock::new(runtime_state),
        pricing: pricing.clone(),
        logger: logger.clone(),
        usage_store,
        inbox_store,
        control_tx: Some(control_tx),
        instance_id: env.get("HEIMDALL_INSTANCE_ID").cloned().unwrap_or_default(),
        management_token: env
            .get("HEIMDALL_MANAGEMENT_TOKEN")
            .cloned()
            .filter(|value| !value.is_empty()),
        reload_lock: AsyncMutex::new(()),
    });

    let refresher = CacheRefresher {
        data_dir: data_dir.clone(),
        logger: logger.clone(),
        pricing,
        model_info,
    };
    refresher.apply_caches();

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let (reason_tx, reason_rx) = watch::channel::<Option<String>>(None);
    refresher.start(shutdown_rx.clone());
    spawn_config_watcher(state.clone(), shutdown_rx.clone());

    let (host, port) = {
        let runtime = state.runtime.read().expect("runtime lock");
        let router = runtime
            .config
            .get("router")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let host = router
            .get("host")
            .and_then(Value::as_str)
            .unwrap_or("127.0.0.1")
            .to_owned();
        let port = router.get("port").and_then(Value::as_u64).unwrap_or(4000) as u16;
        (host, port)
    };
    let listener = match tokio::net::TcpListener::bind((host.as_str(), port)).await {
        Ok(listener) => listener,
        Err(error) => {
            let mut data = Map::new();
            data.insert("host".into(), Value::String(host));
            data.insert("port".into(), Value::Number(port.into()));
            data.insert("errorMessage".into(), Value::String(error.to_string()));
            logger.error("router_listen_failed", Some(&data));
            std::process::exit(1);
        }
    };

    let vendors: Vec<Value> = state
        .runtime
        .read()
        .ok()
        .and_then(|runtime| runtime.config.get("vendors").cloned())
        .and_then(|vendors| vendors.as_array().cloned())
        .unwrap_or_default()
        .iter()
        .map(|vendor| {
            Value::String(
                vendor
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
            )
        })
        .collect();
    let mut start_data = Map::new();
    start_data.insert("host".into(), Value::String(host));
    start_data.insert("port".into(), Value::Number(port.into()));
    start_data.insert(
        "configPath".into(),
        Value::String(config_path.to_string_lossy().into_owned()),
    );
    start_data.insert("vendors".into(), Value::Array(vendors));
    logger.info("router_started", Some(&start_data));

    let app = axum::Router::new()
        .fallback(handle_request)
        .with_state(state.clone());
    let writer = Arc::new(AsyncMutex::new(tokio::io::stdout()));
    let forward_writer = writer.clone();
    tokio::spawn(async move {
        while let Some(message) = control_rx.recv().await {
            write_control(&forward_writer, &message).await;
        }
    });
    write_control(&writer, &RouterToMain::RouterReady).await;

    let stdin_state = state.clone();
    let stdin_writer = writer.clone();
    let stdin_shutdown = shutdown_tx.clone();
    let stdin_reason = reason_tx.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(tokio::io::stdin()).lines();
        loop {
            match lines.next_line().await {
                Ok(Some(line)) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    match MainToRouter::parse(trimmed) {
                        Ok(MainToRouter::ReloadConfig { request_id }) => {
                            let outcome = reload_config(&stdin_state, "parent-request").await;
                            let message = if outcome.ok {
                                RouterToMain::ConfigReloaded {
                                    request_id,
                                    ok: true,
                                    applied: outcome.applied,
                                    config_revision: outcome.config_revision,
                                    restart_required: outcome.restart_required,
                                    restart_fields: outcome.restart_fields,
                                }
                            } else {
                                RouterToMain::ConfigReloadFailed {
                                    request_id,
                                    ok: false,
                                    error: outcome.error,
                                }
                            };
                            write_control(&stdin_writer, &message).await;
                        }
                        Ok(MainToRouter::Shutdown) => {
                            log_reason(&stdin_state, "parent_request");
                            let _ = stdin_shutdown.send(true);
                            let _ = stdin_reason.send(Some("parent_request".into()));
                            break;
                        }
                        Err(error) => {
                            let mut data = Map::new();
                            data.insert("errorMessage".into(), Value::String(error.to_string()));
                            stdin_state
                                .logger
                                .warn("control_message_invalid", Some(&data));
                        }
                    }
                }
                Ok(None) => {
                    log_reason(&stdin_state, "parent_disconnect");
                    let _ = stdin_shutdown.send(true);
                    let _ = stdin_reason.send(Some("parent_disconnect".into()));
                    break;
                }
                Err(_) => {
                    log_reason(&stdin_state, "parent_disconnect");
                    let _ = stdin_shutdown.send(true);
                    let _ = stdin_reason.send(Some("parent_disconnect".into()));
                    break;
                }
            }
        }
    });

    let signal_state = state.clone();
    let signal_shutdown = shutdown_tx.clone();
    let signal_reason = reason_tx.clone();
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        log_reason(&signal_state, "SIGINT");
        let _ = signal_shutdown.send(true);
        let _ = signal_reason.send(Some("SIGINT".into()));
    });

    let mut serve_reason = reason_rx;
    let serve = axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let _ = serve_reason.changed().await;
        })
        .await;
    if let Err(error) = serve {
        let mut data = Map::new();
        data.insert("errorMessage".into(), Value::String(error.to_string()));
        logger.error("router_server_failed", Some(&data));
        std::process::exit(1);
    }
}
