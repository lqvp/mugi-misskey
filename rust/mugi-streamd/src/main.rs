use std::env;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::{sleep, timeout};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use url::Url;

const CHANNEL_ID: &str = "mugi-main";

fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

#[derive(Clone)]
struct Config {
    host: String,
    token: String,
    runtime_dir: PathBuf,
    python: String,
    status_path: PathBuf,
    dry_run: bool,
    enqueue_timeout: Duration,
    catchup_timeout: Duration,
}

impl Config {
    fn from_env() -> Result<Self, String> {
        let host = env::var("MISSKEY_HOST")
            .map_err(|_| "MISSKEY_HOST is required".to_string())?;
        let token = env::var("MISSKEY_TOKEN")
            .map_err(|_| "MISSKEY_TOKEN is required".to_string())?;
        let home = env::var("HOME").unwrap_or_else(|_| ".".to_string());
        let runtime_dir = env::var("MUGI_RUNTIME_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from(&home).join("mugi").join("runtime"));
        let state_dir = env::var("MUGI_STATE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from(&home).join(".local").join("state").join("mugi"));
        let status_path = env::var("MUGI_STREAM_STATUS_PATH")
            .map(PathBuf::from)
            .unwrap_or_else(|_| state_dir.join("stream_status.json"));
        let dry_run = matches!(
            env::var("MUGI_STREAM_DRY_RUN").as_deref(),
            Ok("1") | Ok("true") | Ok("yes")
        );
        let enqueue_secs = env::var("MUGI_STREAM_ENQUEUE_TIMEOUT_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(30);
        let catchup_secs = env::var("MUGI_STREAM_CATCHUP_TIMEOUT_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(30);
        Ok(Self {
            host,
            token,
            runtime_dir,
            python: env::var("MUGI_PYTHON").unwrap_or_else(|_| "python3".to_string()),
            status_path,
            dry_run,
            enqueue_timeout: Duration::from_secs(enqueue_secs),
            catchup_timeout: Duration::from_secs(catchup_secs),
        })
    }
}

#[derive(Serialize, Default)]
struct Status {
    connected: bool,
    connected_at: Option<f64>,
    last_event_at: Option<f64>,
    last_error_at: Option<f64>,
    updated_at: f64,
}

impl Status {
    fn write(&mut self, path: &PathBuf) {
        self.updated_at = now_secs();
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(text) = serde_json::to_string(self) {
            let _ = std::fs::write(path, format!("{text}\n"));
        }
    }
}

fn stream_url(host: &str, token: &str) -> Result<Url, String> {
    let mut url = Url::parse(host).map_err(|e| format!("MISSKEY_HOST: {e}"))?;
    match url.scheme() {
        "http" => url
            .set_scheme("ws")
            .map_err(|_| "could not use ws scheme".to_string())?,
        "https" => url
            .set_scheme("wss")
            .map_err(|_| "could not use wss scheme".to_string())?,
        other => return Err(format!("MISSKEY_HOST must use http or https, got {other}")),
    }
    url.set_path("/streaming");
    url.set_query(None);
    url.query_pairs_mut().append_pair("i", token);
    Ok(url)
}

fn to_webhook_payload(notification: &Value, host: &str) -> Option<Value> {
    let obj = notification.as_object()?;
    let mapped = match obj.get("type")?.as_str()? {
        "mention" => "mention",
        "reply" => "reply",
        "quote" => "quote",
        "renote" => "renote",
        "follow" => "followed",
        "reaction" => "reaction",
        _ => return None,
    };
    let mut body = obj.clone();
    body.remove("type");
    Some(json!({
        "server": host.trim_end_matches('/'),
        "type": mapped,
        "eventId": obj.get("id").cloned().unwrap_or(Value::Null),
        "body": Value::Object(body),
    }))
}

fn spawn_catchup(config: Config) {
    tokio::spawn(async move {
        let mut command = Command::new(&config.python);
        command
            .current_dir(&config.runtime_dir)
            .env("PYTHONPATH", &config.runtime_dir)
            .arg("-m")
            .arg("mugi_runtime.cli")
            .arg("notify-catchup")
            .kill_on_drop(true);
        match timeout(config.catchup_timeout, command.output()).await {
            Ok(Ok(output)) if output.status.success() => {
                eprintln!("mugi-streamd: notify catch-up finished");
            }
            Ok(Ok(output)) => {
                eprintln!(
                    "mugi-streamd: notify catch-up failed status={}",
                    output.status
                );
            }
            Ok(Err(error)) => {
                eprintln!("mugi-streamd: notify catch-up failed: {error}");
            }
            Err(_) => {
                eprintln!("mugi-streamd: notify catch-up timed out");
            }
        }
    });
}

fn spawn_enqueue(config: Config, payload: Value) {
    tokio::spawn(async move {
        let text = match serde_json::to_string(&payload) {
            Ok(text) => text,
            Err(error) => {
                eprintln!("mugi-streamd: payload serialization failed: {error}");
                return;
            }
        };
        let mut command = Command::new(&config.python);
        command
            .current_dir(&config.runtime_dir)
            .env("PYTHONPATH", &config.runtime_dir)
            .arg("-m")
            .arg("mugi_runtime.cli")
            .arg("enqueue-event")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                eprintln!("mugi-streamd: enqueue spawn failed: {error}");
                return;
            }
        };
        if let Some(mut stdin) = child.stdin.take() {
            if let Err(error) = stdin.write_all(format!("{text}\n").as_bytes()).await {
                eprintln!("mugi-streamd: enqueue stdin failed: {error}");
                return;
            }
        }
        match timeout(config.enqueue_timeout, child.wait_with_output()).await {
            Ok(Ok(output)) if output.status.success() => {
                let line = String::from_utf8_lossy(&output.stdout);
                if let Ok(value) = serde_json::from_str::<Value>(line.trim()) {
                    eprintln!(
                        "mugi-streamd: event queued={} duplicate={}",
                        value.get("queued").and_then(Value::as_bool).unwrap_or(false),
                        value.get("duplicate").and_then(Value::as_bool).unwrap_or(false),
                    );
                }
            }
            Ok(Ok(output)) => {
                eprintln!("mugi-streamd: enqueue failed status={}", output.status);
            }
            Ok(Err(error)) => {
                eprintln!("mugi-streamd: enqueue failed: {error}");
            }
            Err(_) => {
                eprintln!("mugi-streamd: enqueue timed out");
            }
        }
    });
}

async fn run() -> Result<(), String> {
    let config = Config::from_env()?;
    let url = stream_url(&config.host, &config.token)?;
    let mut status = Status::default();
    let mut delay = Duration::from_secs(1);
    loop {
        status.write(&config.status_path);
        match connect_async(url.as_str()).await {
            Ok((mut socket, _)) => {
                delay = Duration::from_secs(1);
                status.connected = true;
                status.connected_at = Some(now_secs());
                status.write(&config.status_path);
                eprintln!("mugi-streamd: connected");
                let connect = json!({
                    "type": "connect",
                    "body": {"channel": "main", "id": CHANNEL_ID, "pong": true}
                });
                if let Err(error) = socket
                    .send(Message::Text(connect.to_string().into()))
                    .await
                {
                    eprintln!("mugi-streamd: channel connect failed: {error}");
                    status.connected = false;
                    status.last_error_at = Some(now_secs());
                    status.write(&config.status_path);
                    sleep(delay).await;
                    delay = (delay * 2).min(Duration::from_secs(60));
                    continue;
                }
                if !config.dry_run {
                    spawn_catchup(config.clone());
                }
                loop {
                    match socket.next().await {
                        Some(Ok(Message::Text(text))) => {
                            let value: Value = match serde_json::from_str(text.as_str()) {
                                Ok(value) => value,
                                Err(_) => continue,
                            };
                            let body = match value.get("body") {
                                Some(body) => body,
                                None => continue,
                            };
                            if value.get("type").and_then(Value::as_str) != Some("channel")
                                || body.get("id").and_then(Value::as_str) != Some(CHANNEL_ID)
                                || body.get("type").and_then(Value::as_str) != Some("notification")
                            {
                                continue;
                            }
                            let notification = match body.get("body") {
                                Some(notification) => notification,
                                None => continue,
                            };
                            let payload = match to_webhook_payload(notification, &config.host) {
                                Some(payload) => payload,
                                None => continue,
                            };
                            status.last_event_at = Some(now_secs());
                            status.write(&config.status_path);
                            if config.dry_run {
                                eprintln!(
                                    "mugi-streamd: dry-run event type={}",
                                    payload.get("type").and_then(Value::as_str).unwrap_or("")
                                );
                            } else {
                                spawn_enqueue(config.clone(), payload);
                            }
                        }
                        Some(Ok(Message::Ping(payload))) => {
                            let _ = socket.send(Message::Pong(payload)).await;
                        }
                        Some(Ok(Message::Close(_))) | None => {
                            eprintln!("mugi-streamd: disconnected");
                            break;
                        }
                        Some(Err(error)) => {
                            eprintln!("mugi-streamd: stream error: {error}");
                            status.last_error_at = Some(now_secs());
                            break;
                        }
                        _ => {}
                    }
                }
                status.connected = false;
                status.write(&config.status_path);
            }
            Err(error) => {
                status.connected = false;
                status.last_error_at = Some(now_secs());
                status.write(&config.status_path);
                eprintln!("mugi-streamd: connect failed: {error}");
            }
        }
        eprintln!("mugi-streamd: reconnecting in {}s", delay.as_secs());
        sleep(delay).await;
        delay = (delay * 2).min(Duration::from_secs(60));
    }
}

#[tokio::main]
async fn main() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    if let Err(error) = run().await {
        eprintln!("mugi-streamd: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_wss_url_with_encoded_token() {
        let url = stream_url("https://example.test/", "t&1").unwrap();
        assert_eq!(url.as_str(), "wss://example.test/streaming?i=t%261");
    }

    #[test]
    fn builds_ws_url_for_http() {
        let url = stream_url("http://example.test", "token").unwrap();
        assert_eq!(url.as_str(), "ws://example.test/streaming?i=token");
    }

    #[test]
    fn maps_mention_payload() {
        let payload = to_webhook_payload(
            &json!({"id": "n1", "type": "mention", "note": {"id": "n1"}}),
            "https://example.test/",
        )
        .unwrap();
        assert_eq!(payload["type"], "mention");
        assert_eq!(payload["eventId"], "n1");
        assert_eq!(payload["server"], "https://example.test");
        assert_eq!(payload["body"]["note"]["id"], "n1");
        assert!(payload["body"].get("type").is_none());
    }

    #[test]
    fn maps_follow_to_followed() {
        let payload =
            to_webhook_payload(&json!({"id": "f1", "type": "follow"}), "https://example.test")
                .unwrap();
        assert_eq!(payload["type"], "followed");
    }

    #[test]
    fn ignores_unknown_notifications() {
        assert!(to_webhook_payload(&json!({"id": "x", "type": "pollEnded"}), "https://example.test").is_none());
    }
}
