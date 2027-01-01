//! Configurazione dalle variabili d'ambiente, con la semantica di server.js:
//! `process.env.X || default` per stringhe e porta, `Number(x) || default`
//! per i numeri (quindi "0", "" e "abc" valgono il default, "Infinity" e
//! "0x10" sono validi). server.js non legge `.env`: nemmeno il binario.

use std::path::PathBuf;

use crate::diag::Caps;
use crate::limits::TraceQuota;
use crate::util::js_number;

pub struct Config {
    /// Valore di PORT com'e' (per il log d'avvio) e la porta.
    pub port_text: String,
    pub port: u16,
    /// Nuova (vedi DEVIAZIONI.md): interfaccia; Node usa sempre 127.0.0.1.
    pub host: String,
    pub data_path: PathBuf,
    pub data_v2_path: PathBuf,
    pub diag_dir: PathBuf,
    pub caps: Caps,
    pub diag_ip_day_max: f64,
    pub traces_dir: PathBuf,
    pub trace_caps: crate::traces::Caps,
    pub trace_quota: TraceQuota,
    /// Corpi di tracce letti insieme, e tempo massimo per riceverne uno.
    pub traces_max_reading: f64,
    /// Di questi, quanti dallo stesso indirizzo.
    pub traces_ip_max_reading: f64,
    pub traces_body_timeout_ms: f64,
    /// NODE_ENV=test monta /__test/throw-500.
    pub test_routes: bool,
    /// Timer di pulizia (spenti nei test unitari, che chiamano le funzioni).
    pub timers: bool,
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

fn env_num(name: &str, default: f64) -> f64 {
    match env(name).and_then(|v| js_number(&v)) {
        Some(n) if n != 0.0 && !n.is_nan() => n,
        _ => default,
    }
}

/// `path.dirname` di Node (POSIX).
pub fn dirname(p: &str) -> String {
    let b = p.as_bytes();
    if b.is_empty() {
        return ".".into();
    }
    let has_root = b[0] == b'/';
    let mut end: Option<usize> = None;
    let mut matched_slash = true;
    for i in (1..b.len()).rev() {
        if b[i] == b'/' {
            if !matched_slash {
                end = Some(i);
                break;
            }
        } else {
            matched_slash = false;
        }
    }
    match end {
        None => (if has_root { "/" } else { "." }).into(),
        Some(1) if has_root => "//".into(),
        Some(e) => p[..e].to_string(),
    }
}

/// `path.join(a, b)` di Node (POSIX) = `normalize(a + '/' + b)`.
pub fn join(a: &str, b: &str) -> String {
    let joined = if a.is_empty() { b.to_string() } else if b.is_empty() { a.to_string() } else { format!("{a}/{b}") };
    normalize(&joined)
}

/// `path.normalize` di Node (POSIX).
pub fn normalize(p: &str) -> String {
    if p.is_empty() {
        return ".".into();
    }
    let absolute = p.starts_with('/');
    let trailing = p.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|l| *l != "..") {
                    parts.pop();
                } else if !absolute {
                    parts.push("..");
                }
            }
            s => parts.push(s),
        }
    }
    let mut out = parts.join("/");
    if out.is_empty() && !absolute {
        out = ".".into();
    }
    if !out.is_empty() && trailing {
        out.push('/');
    }
    if absolute { format!("/{out}") } else { out }
}

impl Config {
    pub fn from_env() -> Result<Config, String> {
        let port_text = env("PORT").unwrap_or_else(|| "3040".into());
        let port: u16 = port_text.trim().parse().map_err(|_| format!("PORT non valida: {port_text}"))?;
        let data_path = env("DATA_PATH").unwrap_or_else(|| "/var/lib/calib-telemetry/sessions.jsonl".into());
        let data_v2_path = env("DATA_V2_PATH").unwrap_or_else(|| "/var/lib/calib-telemetry/events-v2.jsonl".into());
        let diag_dir = env("DIAG_DIR").unwrap_or_else(|| join(&dirname(&data_v2_path), "diagnostics"));
        let traces_dir = env("TRACES_DIR").unwrap_or_else(|| join(&dirname(&data_v2_path), "traces"));
        Ok(Config {
            port_text,
            port,
            host: env("HOST").unwrap_or_else(|| "127.0.0.1".into()),
            data_path: data_path.into(),
            data_v2_path: data_v2_path.into(),
            diag_dir: diag_dir.into(),
            traces_dir: traces_dir.into(),
            trace_caps: crate::traces::Caps { dir_limit: env_num("TRACES_DIR_LIMIT", 12e9), daily_limit: env_num("TRACES_DAILY_MAX_BYTES", 100e6) },
            trace_quota: TraceQuota {
                minute_max: env_num("TRACES_IP_MINUTE_MAX", 20.0),
                day_max: env_num("TRACES_IP_DAY_MAX", 80.0),
                day_max_bytes: env_num("TRACES_IP_DAY_MAX_BYTES", 15e6),
            },
            traces_max_reading: env_num("TRACES_MAX_READING", 16.0),
            traces_ip_max_reading: env_num("TRACES_IP_MAX_READING", 3.0),
            traces_body_timeout_ms: env_num("TRACES_BODY_TIMEOUT_MS", 60_000.0),
            caps: Caps {
                dir_limit: env_num("DIAG_DIR_LIMIT", 200.0 * 1024.0 * 1024.0),
                max_files: env_num("DIAG_MAX_FILES", 10_000.0),
                daily_max_reports: env_num("DIAG_DAILY_MAX_REPORTS", 50.0),
                daily_max_bytes: env_num("DIAG_DAILY_MAX_BYTES", 10.0 * 1024.0 * 1024.0),
            },
            diag_ip_day_max: env_num("DIAG_IP_DAY_MAX", 6.0),
            test_routes: std::env::var("NODE_ENV").is_ok_and(|v| v == "test"),
            timers: true,
        })
    }
}

#[cfg(test)]
impl Config {
    /// Configurazione dei test: tutto in `dir`, niente timer, route di test.
    pub fn for_test(dir: &std::path::Path) -> Config {
        Config {
            port_text: "0".into(),
            port: 0,
            host: "127.0.0.1".into(),
            data_path: dir.join("sessions.jsonl"),
            data_v2_path: dir.join("events-v2.jsonl"),
            diag_dir: dir.join("diagnostics"),
            traces_dir: dir.join("traces"),
            trace_caps: crate::traces::Caps { dir_limit: 12e9, daily_limit: 100e6 },
            trace_quota: TraceQuota { minute_max: 20.0, day_max: 80.0, day_max_bytes: 15e6 },
            traces_max_reading: 16.0,
            traces_ip_max_reading: 3.0,
            traces_body_timeout_ms: 60_000.0,
            caps: Caps {
                dir_limit: 200.0 * 1024.0 * 1024.0,
                max_files: 10_000.0,
                daily_max_reports: 50.0,
                daily_max_bytes: 10.0 * 1024.0 * 1024.0,
            },
            diag_ip_day_max: 6.0,
            test_routes: true,
            timers: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percorsi_come_node() {
        assert_eq!(dirname("/var/lib/calib-telemetry/events-v2.jsonl"), "/var/lib/calib-telemetry");
        assert_eq!(dirname("events.jsonl"), ".");
        assert_eq!(dirname("/a/b/"), "/a");
        assert_eq!(dirname("/x"), "/");
        assert_eq!(dirname("//x"), "//");
        assert_eq!(join(".", "diagnostics"), "diagnostics");
        assert_eq!(join("/", "diagnostics"), "/diagnostics");
        assert_eq!(join("//", "diagnostics"), "/diagnostics");
        assert_eq!(join("/a/b", "diagnostics"), "/a/b/diagnostics");
        assert_eq!(join("a/../..", "d"), "../d");
    }
}
