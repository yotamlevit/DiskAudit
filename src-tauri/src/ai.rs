// Optional AI analysis: the ONLY code in DiskAudit that uses the network.
//
// Nothing here runs unless the user has set up a provider in the app and
// asked for an analysis. Each call sends exactly the text the UI built (a
// folder report: names and sizes, never file contents) to the ONE endpoint
// the user configured, and returns the model's text. No telemetry, no other
// hosts, and the API key is never logged or echoed in an error.
//
// Two wire formats cover every provider:
//   * "anthropic" — the Claude Messages API (api.anthropic.com), spoken
//     natively over raw HTTP (there is no official Rust SDK).
//   * "openai"    — the OpenAI-compatible chat-completions shape that
//     OpenRouter, OpenAI, Ollama, LM Studio and most gateways expose.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

const ANTHROPIC_VERSION: &str = "2026-10-21";
/// Room for a long analysis; non-streaming, so kept under HTTP timeouts.
const MAX_TOKENS: u32 = 16_000;
/// Thinking models can take minutes on a large report.
const CHAT_TIMEOUT: Duration = Duration::from_secs(600);
const LIST_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Deserialize, Clone)]
pub struct AiConfig {
    /// "anthropic" | "openai"
    pub kind: String,
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub model: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct AiReply {
    pub text: String,
    /// The model that actually answered, as the provider reports it.
    pub model: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// The reply was cut off at the output limit.
    pub truncated: bool,
}

/// Normalised base URL, or why it is refused. Plain http is allowed only to
/// this machine (local model servers); anything else must be https so the
/// key and the report are never sent in the clear.
fn checked_base(cfg: &AiConfig) -> Result<String, String> {
    let base = cfg.base_url.trim().trim_end_matches('/').to_string();
    let lower = base.to_ascii_lowercase();
    if lower.starts_with("https://") && lower.len() > "https://".len() {
        return Ok(base);
    }
    if let Some(rest) = lower.strip_prefix("http://") {
        let host = rest.split(['/', ':']).next().unwrap_or("");
        let bracketed = rest.starts_with("[::1]");
        if matches!(host, "localhost" | "127.0.0.1") || bracketed {
            return Ok(base);
        }
        return Err(
            "Refusing to send your data over plain http. Use an https:// address \
             (http:// is allowed only for a model running on this computer)."
                .to_string(),
        );
    }
    Err(
        "The provider address must start with https:// (or http://localhost for a local model)."
            .to_string(),
    )
}

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout(timeout)
        .user_agent(concat!("DiskAudit/", env!("CARGO_PKG_VERSION")))
        .build()
}

fn with_auth(req: ureq::Request, cfg: &AiConfig) -> ureq::Request {
    let key = cfg.api_key.trim();
    if cfg.kind == "anthropic" {
        req.set("x-api-key", key)
            .set("anthropic-version", ANTHROPIC_VERSION)
    } else if key.is_empty() {
        req
    } else {
        req.set("Authorization", &format!("Bearer {key}"))
    }
}

/// Provider's own error message, if the body has one in a known shape.
fn provider_message(body: &str) -> Option<String> {
    let v: Value = serde_json::from_str(body).ok()?;
    let e = v.get("error")?;
    let msg = e
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| e.as_str())?;
    let mut msg: String = msg.chars().take(300).collect();
    if msg.is_empty() {
        return None;
    }
    if !msg.ends_with('.') {
        msg.push('.');
    }
    Some(msg)
}

fn explain(err: ureq::Error) -> String {
    match err {
        ureq::Error::Status(code, resp) => {
            let body = resp.into_string().unwrap_or_default();
            let detail = provider_message(&body)
                .map(|m| format!(" The provider said: {m}"))
                .unwrap_or_default();
            let lead = match code {
                401 | 403 => "The provider rejected the API key.".to_string(),
                404 => "The provider did not recognise that address or model.".to_string(),
                402 => "The provider says the account is out of credit.".to_string(),
                429 => "The provider is rate-limiting this key (or it is out of credit). Try again shortly.".to_string(),
                500..=599 => format!("The provider had a problem (HTTP {code}). Try again shortly."),
                _ => format!("The provider refused the request (HTTP {code})."),
            };
            format!("{lead}{detail}")
        }
        ureq::Error::Transport(t) => format!(
            "Could not reach the provider ({}). Check the address and your connection{}",
            t.kind(),
            if t.kind() == ureq::ErrorKind::ConnectionFailed {
                " — for a local model, make sure it is running."
            } else {
                "."
            }
        ),
    }
}

/// Model ids the provider offers (for the setup screen's picker).
pub fn list_models(cfg: &AiConfig) -> Result<Vec<String>, String> {
    let base = checked_base(cfg)?;
    let url = if cfg.kind == "anthropic" {
        format!("{base}/v1/models?limit=1000")
    } else {
        format!("{base}/models")
    };
    let resp = with_auth(agent(LIST_TIMEOUT).get(&url), cfg)
        .call()
        .map_err(explain)?;
    let v: Value = resp
        .into_json()
        .map_err(|_| "The provider's model list was not valid JSON.".to_string())?;
    // OpenAI-compatible and Anthropic: { data: [{ id }] }. Ollama's native
    // shape ({ models: [{ name }] }) is accepted too.
    let list = v
        .get("data")
        .or_else(|| v.get("models"))
        .and_then(Value::as_array)
        .ok_or("The provider's model list had an unexpected shape.")?;
    let mut ids: Vec<String> = list
        .iter()
        .filter_map(|m| {
            m.get("id")
                .or_else(|| m.get("name"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

/// One request, one reply.
pub fn chat(cfg: &AiConfig, system: &str, user: &str) -> Result<AiReply, String> {
    let base = checked_base(cfg)?;
    let model = cfg.model.trim();
    if model.is_empty() {
        return Err("Choose a model first.".to_string());
    }
    let ag = agent(CHAT_TIMEOUT);
    if cfg.kind == "anthropic" {
        let body = json!({
            "model": model,
            "max_tokens": MAX_TOKENS,
            "system": system,
            "messages": [{ "role": "user", "content": user }]
        });
        let resp = with_auth(ag.post(&format!("{base}/v1/messages")), cfg)
            .send_json(body)
            .map_err(explain)?;
        let v: Value = resp
            .into_json()
            .map_err(|_| "The provider's reply was not valid JSON.".to_string())?;
        parse_anthropic(&v)
    } else {
        let body = json!({
            "model": model,
            "messages": [
                { "role": "system", "content": system },
                { "role": "user", "content": user }
            ]
        });
        let resp = with_auth(ag.post(&format!("{base}/chat/completions")), cfg)
            .send_json(body)
            .map_err(explain)?;
        let v: Value = resp
            .into_json()
            .map_err(|_| "The provider's reply was not valid JSON.".to_string())?;
        parse_openai(&v)
    }
}

fn parse_anthropic(v: &Value) -> Result<AiReply, String> {
    let stop = v.get("stop_reason").and_then(Value::as_str).unwrap_or("");
    if stop == "refusal" {
        return Err("The model declined to answer this request.".to_string());
    }
    // Content is a list of blocks; thinking blocks are skipped.
    let text: String = v
        .get("content")
        .and_then(Value::as_array)
        .map(|blocks| {
            blocks
                .iter()
                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default();
    if text.trim().is_empty() {
        return Err("The model returned an empty answer.".to_string());
    }
    let usage = v.get("usage");
    let tokens = |k: &str| {
        usage
            .and_then(|u| u.get(k))
            .and_then(Value::as_u64)
            .unwrap_or(0)
    };
    Ok(AiReply {
        text,
        model: v
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        input_tokens: tokens("input_tokens")
            + tokens("cache_read_input_tokens")
            + tokens("cache_creation_input_tokens"),
        output_tokens: tokens("output_tokens"),
        truncated: stop == "max_tokens",
    })
}

fn parse_openai(v: &Value) -> Result<AiReply, String> {
    if let Some(msg) = provider_message(&v.to_string()) {
        // Some gateways report failures inside a 200 response.
        return Err(format!("The provider reported an error: {msg}"));
    }
    let choice = v
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
        .ok_or("The provider's reply had no answer in it.")?;
    let content = choice.get("message").and_then(|m| m.get("content"));
    // Usually a string; some servers send a list of text parts.
    let text = match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    };
    if text.trim().is_empty() {
        return Err("The model returned an empty answer.".to_string());
    }
    let usage = v.get("usage");
    let tokens = |k: &str| {
        usage
            .and_then(|u| u.get(k))
            .and_then(Value::as_u64)
            .unwrap_or(0)
    };
    Ok(AiReply {
        text,
        model: v
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        input_tokens: tokens("prompt_tokens"),
        output_tokens: tokens("completion_tokens"),
        truncated: choice.get("finish_reason").and_then(Value::as_str) == Some("length"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;

    fn cfg(kind: &str, base: &str) -> AiConfig {
        AiConfig {
            kind: kind.to_string(),
            base_url: base.to_string(),
            api_key: "sk-test-SECRET".to_string(),
            model: "m1".to_string(),
        }
    }

    /// One-shot local HTTP server: answers a single request with `status` +
    /// `body` and hands back what it received.
    fn serve_once(status: &str, body: &str) -> (String, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let (status, body) = (status.to_string(), body.to_string());
        let h = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut head = String::new();
            let mut len = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap();
                }
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                head.push_str(&line);
            }
            let mut payload = vec![0u8; len];
            reader.read_exact(&mut payload).unwrap();
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            format!("{head}\n{}", String::from_utf8_lossy(&payload))
        });
        (addr, h)
    }

    #[test]
    fn only_https_or_this_machine() {
        assert!(checked_base(&cfg("openai", "https://openrouter.ai/api/v1/")).is_ok());
        assert_eq!(
            checked_base(&cfg("openai", " http://localhost:11434/v1/ ")).unwrap(),
            "http://localhost:11434/v1"
        );
        assert!(checked_base(&cfg("openai", "http://127.0.0.1:1234/v1")).is_ok());
        assert!(checked_base(&cfg("openai", "http://[::1]:1234/v1")).is_ok());
        // Plain http to anything else would put the key on the wire.
        assert!(checked_base(&cfg("openai", "http://example.com/v1")).is_err());
        assert!(checked_base(&cfg("openai", "http://localhost.evil.com/v1")).is_err());
        assert!(checked_base(&cfg("openai", "http://127.0.0.1.evil.com/v1")).is_err());
        assert!(checked_base(&cfg("openai", "ftp://x")).is_err());
        assert!(checked_base(&cfg("openai", "https://")).is_err());
        assert!(checked_base(&cfg("openai", "")).is_err());
    }

    #[test]
    fn openai_compatible_round_trip() {
        let (base, h) = serve_once(
            "200 OK",
            r#"{"model":"m1-real","choices":[{"message":{"role":"assistant","content":"hello"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":3}}"#,
        );
        let reply = chat(&cfg("openai", &format!("{base}/v1")), "SYS", "USER").unwrap();
        assert_eq!(
            reply,
            AiReply {
                text: "hello".into(),
                model: "m1-real".into(),
                input_tokens: 12,
                output_tokens: 3,
                truncated: false
            }
        );
        let seen = h.join().unwrap();
        assert!(seen.starts_with("POST /v1/chat/completions "), "{seen}");
        assert!(seen
            .to_lowercase()
            .contains("authorization: bearer sk-test-secret"));
        let body: Value = serde_json::from_str(seen.rsplit('\n').next().unwrap()).unwrap();
        assert_eq!(body["model"], "m1");
        assert_eq!(
            body["messages"][0],
            json!({"role":"system","content":"SYS"})
        );
        assert_eq!(body["messages"][1], json!({"role":"user","content":"USER"}));
        // Sampling parameters are deliberately not sent.
        assert!(body.get("temperature").is_none());
    }

    #[test]
    fn anthropic_round_trip_skips_thinking_blocks() {
        let (base, h) = serve_once(
            "200 OK",
            r#"{"model":"claude-opus-5-5","stop_reason":"end_turn","content":[{"type":"thinking","thinking":""},{"type":"text","text":"part one, "},{"type":"text","text":"part two"}],"usage":{"input_tokens":100,"cache_read_input_tokens":5,"output_tokens":40}}"#,
        );
        let reply = chat(&cfg("anthropic", &base), "SYS", "USER").unwrap();
        assert_eq!(reply.text, "part one, part two");
        assert_eq!((reply.input_tokens, reply.output_tokens), (105, 40));
        let seen = h.join().unwrap();
        let lower = seen.to_lowercase();
        assert!(seen.starts_with("POST /v1/messages "), "{seen}");
        assert!(lower.contains("x-api-key: sk-test-secret"));
        assert!(lower.contains("anthropic-version: 2026-10-21"));
        assert!(!lower.contains("authorization:"));
        let body: Value = serde_json::from_str(seen.rsplit('\n').next().unwrap()).unwrap();
        assert_eq!(body["system"], "SYS");
        assert_eq!(body["max_tokens"], 16000);
        assert_eq!(body["messages"], json!([{"role":"user","content":"USER"}]));
        assert!(body.get("temperature").is_none());
    }

    #[test]
    fn refusals_truncation_and_empty_answers() {
        let refusal =
            json!({"stop_reason":"refusal","stop_details":{"category":null},"content":[]});
        assert!(parse_anthropic(&refusal).unwrap_err().contains("declined"));
        let cut = json!({"stop_reason":"max_tokens","content":[{"type":"text","text":"abc"}]});
        assert!(parse_anthropic(&cut).unwrap().truncated);
        let empty =
            json!({"stop_reason":"end_turn","content":[{"type":"thinking","thinking":"x"}]});
        assert!(parse_anthropic(&empty).is_err());
        let parts = json!({"choices":[{"message":{"content":[{"type":"text","text":"a"},{"type":"text","text":"b"}]},"finish_reason":"length"}]});
        let r = parse_openai(&parts).unwrap();
        assert_eq!(r.text, "ab");
        assert!(r.truncated);
        assert!(parse_openai(&json!({"choices":[]})).is_err());
        assert!(parse_openai(&json!({"error":{"message":"no credit"}}))
            .unwrap_err()
            .contains("no credit"));
    }

    #[test]
    fn errors_are_explained_and_never_leak_the_key() {
        let (base, h) = serve_once(
            "401 Unauthorized",
            r#"{"error":{"message":"bad key sk-test-SECRET?"}}"#,
        );
        let err = chat(&cfg("openai", &base), "s", "u").unwrap_err();
        h.join().unwrap();
        assert!(
            err.starts_with("The provider rejected the API key."),
            "{err}"
        );
        // Our own text never contains the key; only the provider's words do.
        assert!(!err
            .split("The provider said:")
            .next()
            .unwrap()
            .contains("SECRET"));

        // Nothing listening: a connection error with advice, not a panic.
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let err = chat(
            &cfg("openai", &format!("http://127.0.0.1:{port}")),
            "s",
            "u",
        )
        .unwrap_err();
        assert!(err.contains("Could not reach the provider"), "{err}");
        assert!(!err.contains("SECRET"));

        let mut no_model = cfg("openai", "https://example.com/v1");
        no_model.model = "  ".into();
        assert_eq!(
            chat(&no_model, "s", "u").unwrap_err(),
            "Choose a model first."
        );
    }

    #[test]
    fn model_lists_in_both_shapes() {
        let (base, h) = serve_once("200 OK", r#"{"data":[{"id":"b"},{"id":"a"},{"id":"b"}]}"#);
        assert_eq!(list_models(&cfg("openai", &base)).unwrap(), vec!["a", "b"]);
        assert!(h.join().unwrap().starts_with("GET /models "));
        let (base, h) = serve_once("200 OK", r#"{"data":[{"id":"claude-opus-5-5"}]}"#);
        assert_eq!(
            list_models(&cfg("anthropic", &base)).unwrap(),
            vec!["claude-opus-5-5"]
        );
        assert!(h.join().unwrap().starts_with("GET /v1/models?limit=1000 "));
        let (base, h) = serve_once("200 OK", r#"{"models":[{"name":"llama3"}]}"#);
        assert_eq!(list_models(&cfg("openai", &base)).unwrap(), vec!["llama3"]);
        h.join().unwrap();
    }

    /// Live check against a model server on this machine. Not run by
    /// default: `cargo test -p diskaudit live_local -- --ignored`
    /// (set DISKAUDIT_LIVE_BASE / DISKAUDIT_LIVE_MODEL to override).
    #[test]
    #[ignore]
    fn live_local_model_server() {
        let base = std::env::var("DISKAUDIT_LIVE_BASE")
            .unwrap_or_else(|_| "http://localhost:11434/v1".to_string());
        let mut c = cfg("openai", &base);
        c.api_key = String::new();
        let models = list_models(&c).expect("list models");
        assert!(!models.is_empty(), "no models installed");
        c.model = std::env::var("DISKAUDIT_LIVE_MODEL").unwrap_or_else(|_| models[0].clone());
        let reply = chat(
            &c,
            "Reply with one JSON object and nothing else.",
            "Return {\"ok\": true}.",
        )
        .expect("chat");
        eprintln!("live reply from {}: {:?}", reply.model, reply);
        assert!(!reply.text.trim().is_empty());
    }
}
