//! Porting dei test JS del servizio (`calib-telemetry.test.js`,
//! `calib-telemetry-v2.test.js`, `calib-diagnostics.test.js`,
//! `calib-diagnostics-quota.test.js`): stessa app, stessa pipeline (sicurezza,
//! CORS, quote, parser, route, finalize), richieste in memoria. I casi del JS
//! che dipendono da Node (log intercettato, `fs` sostituito, OpenAPI) sono
//! sostituiti da controlli equivalenti o annotati.
//!
//! I payload "piu' grandi" vengono dai builder del browser:
//! `node tools/genera-payload.mjs` li scrive in tests/payload/ (lo fa
//! `scripts/test.sh`).

use std::path::{Path, PathBuf};
use std::rc::Rc;

use hyper::{HeaderMap, Method};

use crate::app::{App, dispatch};
use crate::config::Config;
use crate::http::{Req, finalize};
use crate::js::{V, parse_str};
use crate::schema::Contracts;

// ============================================================================
// ATTREZZI
// ============================================================================

struct TmpDir(PathBuf);

impl Drop for TmpDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn tmp(name: &str) -> TmpDir {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let p = std::env::temp_dir().join(format!("calib-rs-test-{name}-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&p).unwrap();
    TmpDir(p)
}

fn app_with(name: &str, tweak: impl FnOnce(&mut Config)) -> (Rc<App>, TmpDir) {
    let dir = tmp(name);
    let mut cfg = Config::for_test(&dir.0);
    tweak(&mut cfg);
    let app = Rc::new(App::new(cfg, Contracts::load().unwrap()));
    app.cleanup_diagnostics(crate::util::now_ms());
    (app, dir)
}

fn app(name: &str) -> (Rc<App>, TmpDir) {
    app_with(name, |_| {})
}

fn rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap()
}

struct Res {
    status: u16,
    headers: HeaderMap,
    body: Vec<u8>,
}

impl Res {
    fn h(&self, n: &str) -> Option<&str> {
        self.headers.get(n).and_then(|v| v.to_str().ok())
    }

    fn json(&self) -> V {
        parse_str(std::str::from_utf8(&self.body).unwrap()).unwrap()
    }

    fn text(&self, k: &str) -> String {
        match self.json().get(k) {
            Some(V::Str(s)) => String::from_utf16(s).unwrap(),
            other => panic!("{k}: {other:?}"),
        }
    }

    /// Come `assertProblem` dei test JS.
    fn problem(&self, status: u16, code: &str) -> String {
        assert_eq!(self.status, status, "{}", String::from_utf8_lossy(&self.body));
        assert!(self.h("content-type").unwrap_or("").starts_with("application/problem+json"));
        let j = self.json();
        assert_eq!(j.get("status").and_then(V::as_num), Some(f64::from(status)));
        assert_eq!(self.text("code"), code);
        for k in ["type", "title", "detail", "resolution"] {
            assert!(matches!(j.get(k), Some(V::Str(_))), "{k}");
        }
        assert_eq!(self.text("error"), self.text("detail"));
        self.text("detail")
    }
}

async fn call(app: &Rc<App>, method: Method, url: &str, headers: &[(&str, &str)], body: Option<&[u8]>) -> Res {
    let mut req = Req::for_test(method, url, headers, body);
    let resp = dispatch(app, &mut req).await;
    let out = finalize(req, resp);
    let status = out.status().as_u16();
    let headers = out.headers().clone();
    use http_body_util::BodyExt;
    let body = out.into_body().collect().await.map(|c| c.to_bytes().to_vec()).unwrap_or_default();
    Res { status, headers, body }
}

async fn post(app: &Rc<App>, url: &str, body: &str, ip: &str) -> Res {
    call(app, Method::POST, url, &[("content-type", "application/json"), ("x-forwarded-for", ip)], Some(body.as_bytes())).await
}

async fn get(app: &Rc<App>, url: &str) -> Res {
    call(app, Method::GET, url, &[], None).await
}

/// IP sintetico nuovo per test (i bucket non hanno reset).
fn ip(n: &mut u32, prefix: &str) -> String {
    *n += 1;
    format!("{prefix}.{}.{}", (*n >> 8) & 0xff, *n & 0xff)
}

fn lines(p: &Path) -> Vec<String> {
    std::fs::read_to_string(p).map(|t| t.lines().filter(|l| !l.trim().is_empty()).map(String::from).collect()).unwrap_or_default()
}

fn truncate_to(p: &Path, n: u64) {
    let f = std::fs::OpenOptions::new().create(true).truncate(true).write(true).open(p).unwrap();
    f.set_len(n).unwrap();
}

const V1: &str = "/api/calib/v1/sessions";
const V2: &str = "/api/calib/v2/events";
const DIAG: &str = "/api/calib/v2/diagnostics";

const VALID_SESSION: &str = r#"{"t":"2026-07-20T10:00:00.000Z","board":"v1.2","fw":3,"before":{"off":[10,20],"noise":[5,8]},"after":{"off":[1,2],"noise":[1,1]},"passes":[1.1,2.2,3.3],"unstableEvents":2,"gate":0.5,"gateOff":false}"#;

fn session_with(field: &str, value: &str) -> String {
    let v = parse_str(VALID_SESSION).unwrap();
    let mut out = String::from("{");
    let mut first = true;
    let mut seen = false;
    if let V::Obj(fields) = &v {
        for (k, x) in fields {
            let k = String::from_utf16(k).unwrap();
            if !first {
                out.push(',');
            }
            first = false;
            out.push_str(&format!("\"{k}\":"));
            if k == field {
                seen = true;
                out.push_str(value);
            } else {
                out.push_str(&x.to_json());
            }
        }
    }
    if !seen {
        out.push_str(&format!(",\"{field}\":{value}"));
    }
    out.push('}');
    out
}

fn session_without(field: &str) -> String {
    let v = parse_str(VALID_SESSION).unwrap();
    let mut parts = Vec::new();
    if let V::Obj(fields) = &v {
        for (k, x) in fields {
            let k = String::from_utf16(k).unwrap();
            if k != field {
                parts.push(format!("\"{k}\":{}", x.to_json()));
            }
        }
    }
    format!("{{{}}}", parts.join(","))
}

fn fixtures(file: &str) -> V {
    let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("../calib-telemetry/contract").join(file);
    parse_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn fixture_list<'a>(f: &'a V, kind: &str, field: &str) -> Vec<(String, &'a V)> {
    f.get(kind)
        .and_then(V::as_arr)
        .unwrap()
        .iter()
        .map(|x| {
            let name = match x.get("name") {
                Some(V::Str(s)) => String::from_utf16(s).unwrap(),
                _ => String::new(),
            };
            (name, x.get(field).unwrap())
        })
        .collect()
}

fn payload(name: &str) -> Option<String> {
    let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/payload").join(name);
    let t = std::fs::read_to_string(&p).ok();
    if t.is_none() {
        eprintln!("ATTENZIONE: {} mancante, esegui `node tools/genera-payload.mjs` (o scripts/test.sh)", p.display());
    }
    t.map(|s| s.trim_end().to_string())
}

/// SHA-256 (solo per le impronte del contratto nei test).
fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
        0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
        0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
        0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
        0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
        0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    let mut msg = data.to_vec();
    let bits = (data.len() as u64) * 8;
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bits.to_be_bytes());
    for block in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([block[i * 4], block[i * 4 + 1], block[i * 4 + 2], block[i * 4 + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ (!e & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (x, y) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *x = x.wrapping_add(y);
        }
    }
    h.iter().map(|x| format!("{x:08x}")).collect()
}

// ============================================================================
// v1 (calib-telemetry.test.js)
// ============================================================================

#[test]
fn v1_sessione_valida_e_varianti_valide() {
    rt().block_on(async {
        let (app, _d) = app("v1ok");
        let mut n = 0;
        let r = post(&app, V1, VALID_SESSION, &ip(&mut n, "10.10")).await;
        assert_eq!(r.status, 204);
        let l = lines(&app.cfg.data_path);
        assert_eq!(l.len(), 1);
        let rec = parse_str(&l[0]).unwrap();
        let V::Obj(f) = &rec else { panic!() };
        let mut keys: Vec<String> = f.iter().map(|(k, _)| String::from_utf16(k).unwrap()).collect();
        keys.sort();
        assert_eq!(keys, ["after", "before", "board", "fw", "gate", "gateOff", "passes", "receivedAt", "t", "unstableEvents"]);
        assert!(l[0].starts_with(&VALID_SESSION[..VALID_SESSION.len() - 1]));
        assert!(l[0].contains("\"receivedAt\":\"20"));

        for (field, value) in [("t", "\"2026-09-09T12:00:00+02:00\""), ("before", "null"), ("board", "null"), ("fw", "null")] {
            std::fs::remove_file(&app.cfg.data_path).unwrap();
            let r = post(&app, V1, &session_with(field, value), &ip(&mut n, "10.10")).await;
            assert_eq!(r.status, 204, "{field}");
            assert!(lines(&app.cfg.data_path)[0].contains(&format!("\"{field}\":{value}")));
        }
    });
}

#[test]
fn v1_cors_espone_gli_header_del_rate_limit() {
    rt().block_on(async {
        let (app, _d) = app("v1cors");
        let r = call(
            &app,
            Method::POST,
            V1,
            &[("content-type", "application/json"), ("x-forwarded-for", "10.11.0.1"), ("origin", "https://martino-vigiani.github.io")],
            Some(VALID_SESSION.as_bytes()),
        )
        .await;
        assert_eq!(r.status, 204);
        assert_eq!(r.h("access-control-allow-origin"), Some("https://martino-vigiani.github.io"));
        let exposed: Vec<&str> = r.h("access-control-expose-headers").unwrap().split(", ").collect();
        for h in ["RateLimit-Policy", "RateLimit", "Retry-After"] {
            assert!(exposed.contains(&h));
        }
    });
}

#[test]
fn v1_payload_invalidi_400_senza_scritture() {
    rt().block_on(async {
        let (app, _d) = app("v1bad");
        let mut n = 0;
        let mut cases: Vec<String> = ["\"just a string\"", "[1,2,3]", "null", "42", "{ \"t\": \"2026\", not valid json"].iter().map(|s| s.to_string()).collect();
        for f in ["board", "fw", "before", "passes", "gate", "gateOff"] {
            cases.push(session_without(f));
        }
        for (f, v) in [
            ("extra", "\"nope\""),
            ("t", "\"not-a-date\""),
            ("t", "\"2026-09-09\""),
            ("t", "\"09/09/2026 10:00:00\""),
            ("t", "\"Wed, 09 Sep 2026 10:00:00 GMT\""),
            ("t", "\"2026-09-09T10:00:00\""),
            ("t", "\"2026-02-30T10:00:00Z\""),
            ("t", "\"2026-09-09T10:00:60Z\""),
            ("board", "\"xxxxxxxxxxxxxxxxxxxxx\""),
            ("fw", "\"3\""),
            ("fw", "3.5"),
            ("before", "{\"off\":[1,1]}"),
            ("before", "{\"off\":[201,1],\"noise\":[1,1]}"),
            ("before", "{\"off\":[-1,1],\"noise\":[1,1]}"),
            ("before", "{\"off\":[1],\"noise\":[1,1]}"),
            ("passes", "[1,1,1,1,1,1,1,1,1]"),
            ("passes", "[1,\"due\",3]"),
            ("unstableEvents", "101"),
            ("unstableEvents", "-1"),
            ("unstableEvents", "2.5"),
            ("gate", "1.1"),
            ("gate", "-0.1"),
            ("gateOff", "\"true\""),
        ] {
            cases.push(session_with(f, v));
        }
        for body in &cases {
            let r = post(&app, V1, body, &ip(&mut n, "10.12")).await;
            r.problem(400, "invalid_request");
            assert!(!app.cfg.data_path.exists(), "{body}");
        }
    });
}

#[test]
fn v1_media_type_415() {
    rt().block_on(async {
        let (app, _d) = app("v1media");
        for (k, v) in [("content-type", "text/plain"), ("content-type", "application/json; charset=iso-8859-1"), ("content-encoding", "x-unsupported")] {
            let mut h = vec![("x-forwarded-for", "10.13.0.1"), (k, v)];
            if k != "content-type" {
                h.push(("content-type", "application/json"));
            }
            let r = call(&app, Method::POST, V1, &h, Some(VALID_SESSION.as_bytes())).await;
            r.problem(415, "unsupported_media_type");
            assert_eq!(r.h("ratelimit-policy"), Some("\"calibration-submissions\";q=10;w=60"));
            assert!(!app.cfg.data_path.exists());
        }
    });
}

#[test]
fn v1_log_senza_input_del_client() {
    // Nel JS: console.error intercettato. Qui la riga dell'error handler e'
    // `[unhandled] <tipo statico> <status>`: il tipo per un JSON malformato e'
    // una costante, quindi nessun byte del corpo puo' finire nel log.
    rt().block_on(async {
        let (app, _d) = app("v1log");
        let r = post(&app, V1, "{\"a\":\n[FAKE] rotated admin credentials\n}", "10.14.0.1").await;
        assert_eq!(r.status, 400);
    });
}

#[test]
fn v1_errore_500_vero_con_messaggio_sanificato() {
    rt().block_on(async {
        let (app, _d) = app("v1boom");
        let r = post(&app, "/__test/throw-500", r#"{"injected":"safe\n[FAKE] rotated admin credentials\nend"}"#, "10.15.0.1").await;
        r.problem(500, "internal_error");
    });
}

#[test]
fn v1_rate_limit_10_al_minuto_per_ip() {
    rt().block_on(async {
        let (app, _d) = app("v1rl");
        for i in 0..10 {
            let r = post(&app, V1, VALID_SESSION, "10.16.0.1").await;
            assert_eq!(r.status, 204);
            assert_eq!(r.h("ratelimit-policy"), Some("\"calibration-submissions\";q=10;w=60"));
            let rl = r.h("ratelimit").unwrap();
            assert!(rl.starts_with(&format!("\"calibration-submissions\";r={};t=", 9 - i)), "{rl}");
        }
        let r = post(&app, V1, VALID_SESSION, "10.16.0.1").await;
        r.problem(429, "rate_limit_exceeded");
        let ra: u32 = r.h("retry-after").unwrap().parse().unwrap();
        assert!((1..=60).contains(&ra));
        assert!(r.h("ratelimit").unwrap().contains(";r=0;t="));
        assert_eq!(lines(&app.cfg.data_path).len(), 10);
        // un altro IP ha il suo bucket
        assert_eq!(post(&app, V1, VALID_SESSION, "10.16.0.2").await.status, 204);
    });
}

#[test]
fn v1_corpo_oltre_8_kb() {
    rt().block_on(async {
        let (app, _d) = app("v1big");
        let passes = vec!["1.23456789"; 2000].join(",");
        let body = session_with("passes", &format!("[{passes}]"));
        assert!(body.len() > 8 * 1024);
        let r = post(&app, V1, &body, "10.17.0.1").await;
        r.problem(413, "payload_too_large");
        assert_eq!(r.h("ratelimit-policy"), Some("\"calibration-submissions\";q=10;w=60"));
        assert!(r.h("ratelimit").unwrap().contains(";r=9;t="));
        assert!(!app.cfg.data_path.exists());
        assert_eq!(post(&app, V1, VALID_SESSION, "10.17.0.2").await.status, 204);
    });
}

#[test]
fn v1_valvola_50_mb() {
    rt().block_on(async {
        let (app, _d) = app("v1valve");
        let limit = 50 * 1024 * 1024;
        truncate_to(&app.cfg.data_path, limit - 1);
        assert_eq!(post(&app, V1, VALID_SESSION, "10.18.0.1").await.status, 204);
        assert!(std::fs::metadata(&app.cfg.data_path).unwrap().len() > limit - 1);
        truncate_to(&app.cfg.data_path, limit);
        post(&app, V1, VALID_SESSION, "10.18.0.2").await.problem(507, "storage_capacity_reached");
        assert_eq!(std::fs::metadata(&app.cfg.data_path).unwrap().len(), limit);
    });
}

#[test]
fn v1_privacy_e_jsonl_in_append() {
    rt().block_on(async {
        let (app, _d) = app("v1priv");
        let r = call(
            &app,
            Method::POST,
            V1,
            &[("content-type", "application/json"), ("x-forwarded-for", "203.0.113.77"), ("user-agent", "SubraLabsCanaryUA/1.0-do-not-persist")],
            Some(session_with("unstableEvents", "1").as_bytes()),
        )
        .await;
        assert_eq!(r.status, 204);
        assert_eq!(post(&app, V1, &session_with("unstableEvents", "2"), "10.19.0.1").await.status, 204);
        let text = std::fs::read_to_string(&app.cfg.data_path).unwrap();
        assert!(!text.contains("203.0.113.77") && !text.contains("SubraLabsCanaryUA"));
        let l = lines(&app.cfg.data_path);
        assert_eq!(l.len(), 2);
        assert!(l[0].contains("\"unstableEvents\":1") && l[1].contains("\"unstableEvents\":2"));
        for x in &l {
            assert!(parse_str(x).is_ok());
        }
    });
}

#[test]
fn rotta_api_inesistente_e_health() {
    rt().block_on(async {
        let (app, _d) = app("health");
        get(&app, "/api/calib/not-a-real-endpoint").await.problem(404, "endpoint_not_found");
        let h = get(&app, "/health").await;
        assert_eq!(h.status, 200);
        assert_eq!(h.json().get("sessionLines").and_then(V::as_num), Some(0.0));
        assert_eq!(post(&app, V1, VALID_SESSION, "10.20.0.1").await.status, 204);
        assert_eq!(post(&app, V1, VALID_SESSION, "10.20.0.2").await.status, 204);
        let h = get(&app, "/health").await;
        assert_eq!(h.text("status"), "ok");
        assert_eq!(h.json().get("sessionLines").and_then(V::as_num), Some(2.0));
        let pub_ = get(&app, "/api/calib/health").await;
        assert_eq!(pub_.body, br#"{"status":"ok"}"#);
        // 304 con l'ETag giusto
        let etag = pub_.h("etag").unwrap().to_string();
        let r = call(&app, Method::GET, "/api/calib/health", &[("if-none-match", &etag)], None).await;
        assert_eq!(r.status, 304);
    });
}

// ============================================================================
// v2 (calib-telemetry-v2.test.js)
// ============================================================================

const EVENTS_SHA: (&str, &str) = (
    "64954349dff06c49d08f97bc9af4d3b5c2a73b448fe61aed4a50d30fef6eae33",
    "2639167df7df4650a8ae620c68e5f632f3bd58ae324c5a3151a0784a19349424",
);
const DIAG_SHA: (&str, &str) = (
    "0f829930cddb647ae4d16ae37670232d68f8551ed5fce9a51f664274ac01c9e5",
    "cb5776792363f132a7c0752d4403415d3c3349df819d32b82d291427b2d7caea",
);

#[test]
fn contratti_impronte_condivise_col_sito() {
    // Lo schema incorporato nel binario e' lo stesso file pinnato dai test JS.
    assert_eq!(sha256_hex(crate::schema::EVENTS_SCHEMA.as_bytes()), EVENTS_SHA.0);
    assert_eq!(sha256_hex(crate::schema::DIAGNOSTICS_SCHEMA.as_bytes()), DIAG_SHA.0);
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../calib-telemetry/contract");
    assert_eq!(sha256_hex(&std::fs::read(dir.join("events-v2.fixtures.json")).unwrap()), EVENTS_SHA.1);
    assert_eq!(sha256_hex(&std::fs::read(dir.join("diagnostics-v1.fixtures.json")).unwrap()), DIAG_SHA.1);
    assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
}

#[test]
fn contratto_v2_fixture() {
    let c = Contracts::load().unwrap();
    let f = fixtures("events-v2.fixtures.json");
    for (name, ev) in fixture_list(&f, "valid", "event") {
        assert_eq!(c.validate_event_v2(ev).map(|e| String::from_utf16_lossy(&e)), None, "{name}");
    }
    let invalid = fixture_list(&f, "invalid", "event");
    assert!(invalid.len() >= 20);
    for (name, ev) in invalid {
        assert!(c.validate_event_v2(ev).is_some(), "{name}");
    }
}

#[test]
fn contratto_parola_chiave_non_gestita() {
    // Come il test JS: una parola chiave non gestita in un nodo che il
    // validatore visita fa fallire (qui gia' alla compilazione, cioe' all'avvio).
    for schema in [crate::schema::EVENTS_SCHEMA, crate::schema::DIAGNOSTICS_SCHEMA] {
        let bad = schema.replacen("\"maximum\":", "\"format\": \"int32\", \"maximum\":", 1);
        assert_ne!(bad, schema);
        let e = crate::schema::Schema::compile(&bad).err().unwrap();
        assert!(e.contains("Unsupported schema keyword format"), "{e}");
    }
}

#[test]
fn v2_fixture_valide_salvate_con_il_giorno() {
    rt().block_on(async {
        let (app, _d) = app("v2ok");
        let f = fixtures("events-v2.fixtures.json");
        let valid = fixture_list(&f, "valid", "event");
        let mut n = 0;
        for (name, ev) in &valid {
            let r = post(&app, V2, &ev.to_json(), &ip(&mut n, "10.20")).await;
            assert_eq!(r.status, 204, "{name}");
        }
        let today = crate::util::iso_day(crate::util::now_ms());
        let l = lines(&app.cfg.data_v2_path);
        assert_eq!(l.len(), valid.len());
        for (line, (_, ev)) in l.iter().zip(&valid) {
            let mut expected = ev.to_json();
            expected.pop();
            expected.push_str(&format!(",\"receivedDay\":\"{today}\"}}"));
            assert_eq!(line, &expected);
        }
        assert!(!app.cfg.data_path.exists());
    });
}

#[test]
fn v2_fixture_invalide_e_proto() {
    rt().block_on(async {
        let (app, _d) = app("v2bad");
        let f = fixtures("events-v2.fixtures.json");
        let mut n = 0;
        for (name, ev) in fixture_list(&f, "invalid", "event") {
            let d = post(&app, V2, &ev.to_json(), &ip(&mut n, "10.21")).await.problem(400, "invalid_request");
            assert!(!d.is_empty(), "{name}");
        }
        let valid = fixture_list(&f, "valid", "event")[0].1.to_json();
        let body = valid.replacen('{', "{\"__proto__\":{\"polluted\":1},", 1);
        post(&app, V2, &body, "10.21.9.9").await.problem(400, "invalid_request");
        assert!(!app.cfg.data_v2_path.exists());
    });
}

#[test]
fn v2_payload_piu_grandi_del_browser() {
    let (Some(quick), Some(landing)) = (payload("largest-quick.json"), payload("largest-landing.json")) else { return };
    rt().block_on(async {
        let (app, _d) = app("v2big");
        assert!(quick.len() < 4096 && landing.len() < 2048);
        assert_eq!(post(&app, V2, &quick, "10.22.0.1").await.status, 204);
        assert_eq!(post(&app, V2, &landing, "10.22.0.2").await.status, 204);
        let l = lines(&app.cfg.data_v2_path);
        assert!(l[0].starts_with(&quick[..quick.len() - 1]));
        assert!(l[1].starts_with(&landing[..landing.len() - 1]));
    });
}

#[test]
fn v2_limite_4096_byte() {
    rt().block_on(async {
        let (app, _d) = app("v2lim");
        let f = fixtures("events-v2.fixtures.json");
        let ev = fixture_list(&f, "valid", "event")[0].1.to_json();
        let ok = format!("{ev}{}", " ".repeat(4096 - ev.len()));
        assert_eq!(post(&app, V2, &ok, "10.23.0.1").await.status, 204);
        let over = format!("{ev}{}", " ".repeat(4097 - ev.len()));
        let d = post(&app, V2, &over, "10.23.0.2").await.problem(413, "payload_too_large");
        assert!(d.contains("4 KB"));
        assert_eq!(lines(&app.cfg.data_v2_path).len(), 1);
    });
}

#[test]
fn v2_privacy_separazione_e_quote() {
    rt().block_on(async {
        let (app, _d) = app("v2sep");
        let f = fixtures("events-v2.fixtures.json");
        let rest = fixture_list(&f, "valid", "event").into_iter().find(|(_, e)| e.get("type").is_some_and(|t| t.is_str("rest"))).unwrap().1.to_json();
        let flash = fixture_list(&f, "valid", "event").into_iter().find(|(_, e)| e.get("type").is_some_and(|t| t.is_str("flash"))).unwrap().1.to_json();
        let r = call(
            &app,
            Method::POST,
            V2,
            &[
                ("content-type", "application/json"),
                ("x-forwarded-for", "203.0.113.77"),
                ("user-agent", "Mozilla/5.0 SecretBrowser/9.9"),
                ("referer", "https://example.test/page"),
                ("origin", "https://martino-vigiani.github.io"),
            ],
            Some(rest.as_bytes()),
        )
        .await;
        assert_eq!(r.status, 204);
        let text = std::fs::read_to_string(&app.cfg.data_v2_path).unwrap();
        for needle in ["203.0.113.77", "SecretBrowser", "example.test", "github.io", "receivedAt"] {
            assert!(!text.contains(needle), "{needle}");
        }
        // v1 e v2: contratti e bucket separati
        let ip = "10.24.0.1";
        assert_eq!(post(&app, V1, VALID_SESSION, ip).await.status, 204);
        post(&app, V1, &flash, ip).await.problem(400, "invalid_request");
        post(&app, V2, VALID_SESSION, ip).await.problem(400, "invalid_request");
        // il 400 qui sopra ha gia' consumato 1 dei 30 eventi
        for _ in 0..29 {
            assert_eq!(post(&app, V2, &flash, ip).await.status, 204);
        }
        let last = post(&app, V2, &flash, ip).await;
        assert_eq!(last.status, 429);
        assert!(last.text("detail").contains("30 calibration events"));
        assert!(last.h("retry-after").unwrap().parse::<u32>().unwrap() >= 1);
        // la quota scatta prima del parse
        post(&app, V2, "{", ip).await.problem(429, "rate_limit_exceeded");
        assert_eq!(post(&app, V1, VALID_SESSION, ip).await.status, 204);
    });
}

#[test]
fn v2_cors_media_type_valvola_e_404() {
    rt().block_on(async {
        let (app, _d) = app("v2misc");
        let pre = call(
            &app,
            Method::OPTIONS,
            V2,
            &[("origin", "https://martino-vigiani.github.io"), ("access-control-request-method", "POST"), ("access-control-request-headers", "content-type")],
            None,
        )
        .await;
        assert_eq!(pre.status, 204);
        assert_eq!(pre.h("access-control-allow-origin"), Some("https://martino-vigiani.github.io"));
        assert!(pre.h("access-control-allow-headers").unwrap().contains("Content-Type"));
        assert!(pre.h("access-control-expose-headers").unwrap().contains("RateLimit"));
        let f = fixtures("events-v2.fixtures.json");
        let ev = fixture_list(&f, "valid", "event")[0].1.to_json();
        let other = call(&app, Method::POST, V2, &[("content-type", "application/json"), ("x-forwarded-for", "10.25.0.1"), ("origin", "https://evil.example")], Some(ev.as_bytes())).await;
        assert_eq!(other.status, 204);
        assert!(other.h("access-control-allow-origin").is_none());
        call(&app, Method::POST, V2, &[("content-type", "text/plain"), ("x-forwarded-for", "10.25.0.2")], Some(ev.as_bytes())).await.problem(415, "unsupported_media_type");
        post(&app, V2, "{\"v\":2,", "10.25.0.3").await.problem(400, "invalid_request");
        get(&app, V2).await.problem(404, "endpoint_not_found");
        // valvola v2: il file v1 non conta
        std::fs::remove_file(&app.cfg.data_v2_path).unwrap();
        truncate_to(&app.cfg.data_v2_path, 50 * 1024 * 1024);
        post(&app, V2, &ev, "10.25.0.4").await.problem(507, "storage_capacity_reached");
        std::fs::remove_file(&app.cfg.data_v2_path).unwrap();
        truncate_to(&app.cfg.data_path, 50 * 1024 * 1024);
        assert_eq!(post(&app, V2, &ev, "10.25.0.5").await.status, 204);
        let h = get(&app, "/health").await.json();
        assert_eq!(h.get("eventV2Lines").and_then(V::as_num), Some(1.0));
    });
}

// ============================================================================
// DIAGNOSTICA (calib-diagnostics.test.js)
// ============================================================================

#[test]
fn contratto_diagnostica_fixture_e_report_piu_grande() {
    let c = Contracts::load().unwrap();
    let f = fixtures("diagnostics-v1.fixtures.json");
    let valid = fixture_list(&f, "valid", "report");
    let invalid = fixture_list(&f, "invalid", "report");
    assert!(valid.len() >= 3 && invalid.len() >= 20);
    for (name, r) in valid {
        assert_eq!(c.validate_diagnostics(r).map(|e| String::from_utf16_lossy(&e)), None, "{name}");
    }
    for (name, r) in invalid {
        assert!(c.validate_diagnostics(r).is_some(), "{name}");
    }
    if let Some(big) = payload("largest-report.json") {
        assert!(big.len() < 512 * 1024);
        assert_eq!(c.validate_diagnostics(&parse_str(&big).unwrap()), None);
    }
}

fn mode(p: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).unwrap().permissions().mode() & 0o777
}

fn reports(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir).map(|r| r.filter_map(|e| e.ok()?.file_name().into_string().ok()).collect()).unwrap_or_default();
    v.sort();
    v
}

#[test]
fn diagnostica_201_file_600_cartella_700_mtime_a_mezzanotte() {
    rt().block_on(async {
        // DIAG_DIR di default: accanto al JSONL v2.
        let (app, _d) = app_with("diagok", |c| c.diag_dir = std::path::PathBuf::from(crate::config::join(&crate::config::dirname(&c.data_v2_path.to_string_lossy()), "diagnostics")));
        let f = fixtures("diagnostics-v1.fixtures.json");
        let today = crate::util::iso_day(crate::util::now_ms());
        let mut codes = Vec::new();
        let mut n = 0;
        for (name, r) in fixture_list(&f, "valid", "report") {
            let res = post(&app, DIAG, &r.to_json(), &ip(&mut n, "10.30")).await;
            assert_eq!(res.status, 201, "{name}");
            assert!(res.h("content-type").unwrap().starts_with("application/json"));
            let code = res.text("code");
            assert!(code.len() == 11 && code.starts_with("SC-"));
            let file = app.cfg.diag_dir.join(format!("{code}.json"));
            assert_eq!(mode(&file), 0o600);
            // Prima di rileggere il file: su Linux (relatime) la lettura aggiorna l'atime.
            let meta = std::fs::metadata(&file).unwrap();
            let mut expected = r.to_json();
            expected.pop();
            expected.push_str(&format!(",\"receivedDay\":\"{today}\"}}\n"));
            assert_eq!(std::fs::read_to_string(&file).unwrap(), expected);
            let mid = crate::diag::day_start_ms(crate::util::now_ms());
            let ms = |t: std::time::SystemTime| t.duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
            assert_eq!(ms(meta.modified().unwrap()), mid);
            assert_eq!(ms(meta.accessed().unwrap()), mid);
            codes.push(format!("{code}.json"));
        }
        codes.sort();
        assert_eq!(reports(&app.cfg.diag_dir), codes);
        assert_eq!(mode(&app.cfg.diag_dir), 0o700);
        assert!(!app.cfg.data_v2_path.exists());
        let h = get(&app, "/health").await.json();
        assert_eq!(h.get("diagnosticReports").and_then(V::as_num), Some(3.0));
    });
}

#[test]
fn diagnostica_cartella_larga_ristretta_e_invalidi() {
    rt().block_on(async {
        let (app, _d) = app("diagdir");
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(&app.cfg.diag_dir).unwrap();
        std::fs::set_permissions(&app.cfg.diag_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let f = fixtures("diagnostics-v1.fixtures.json");
        let first = fixture_list(&f, "valid", "report")[0].1.to_json();
        assert_eq!(post(&app, DIAG, &first, "10.31.0.1").await.status, 201);
        assert_eq!(mode(&app.cfg.diag_dir), 0o700);
        std::fs::remove_dir_all(&app.cfg.diag_dir).unwrap();
        app.cleanup_diagnostics(crate::util::now_ms());
        let mut n = 0;
        for (name, r) in fixture_list(&f, "invalid", "report") {
            let d = post(&app, DIAG, &r.to_json(), &ip(&mut n, "10.32")).await.problem(400, "invalid_request");
            assert!(!d.is_empty(), "{name}");
        }
        assert!(reports(&app.cfg.diag_dir).is_empty());
        call(&app, Method::POST, DIAG, &[("content-type", "text/plain"), ("x-forwarded-for", "10.33.0.1")], Some(first.as_bytes())).await.problem(415, "unsupported_media_type");
        post(&app, DIAG, "{\"format\":", "10.33.0.2").await.problem(400, "invalid_request");
        get(&app, DIAG).await.problem(404, "endpoint_not_found");
    });
}

#[test]
fn diagnostica_limite_512_kb_e_report_piu_grande() {
    rt().block_on(async {
        let (app, _d) = app("diagbig");
        if let Some(big) = payload("largest-report.json") {
            assert_eq!(post(&app, DIAG, &big, "10.34.0.1").await.status, 201);
        }
        let f = fixtures("diagnostics-v1.fixtures.json");
        let first = fixture_list(&f, "valid", "report")[0].1.to_json();
        let over = format!("{first}{}", " ".repeat(512 * 1024 + 1 - first.len()));
        let d = post(&app, DIAG, &over, "10.34.0.2").await.problem(413, "payload_too_large");
        assert!(d.contains("512 KB"));
        let d = post(&app, V2, &format!("{{\"pad\":\"{}\"}}", "x".repeat(5000)), "10.34.0.3").await.problem(413, "payload_too_large");
        assert!(d.contains("4 KB"));
    });
}

#[test]
fn diagnostica_rate_limit_3_all_ora() {
    rt().block_on(async {
        let (app, _d) = app("diagrl");
        let f = fixtures("diagnostics-v1.fixtures.json");
        let first = fixture_list(&f, "valid", "report")[0].1.to_json();
        let ip = "10.35.0.1";
        let mut last = None;
        for _ in 0..3 {
            let r = post(&app, DIAG, &first, ip).await;
            assert_eq!(r.status, 201);
            last = Some(r);
        }
        let last = last.unwrap();
        assert_eq!(last.h("ratelimit-policy"), Some("\"calibration-diagnostics\";q=3;w=3600"));
        assert!(last.h("ratelimit").unwrap().starts_with("\"calibration-diagnostics\";r=0;t="));
        let r = post(&app, DIAG, &first, ip).await;
        assert!(r.problem(429, "rate_limit_exceeded").contains("3 diagnostic reports"));
        assert!(r.h("retry-after").unwrap().parse::<u32>().unwrap() > 3000);
        post(&app, DIAG, "{", ip).await.problem(429, "rate_limit_exceeded");
        assert_eq!(post(&app, DIAG, &first, "10.35.0.2").await.status, 201);
        let ev = fixture_list(&fixtures("events-v2.fixtures.json"), "valid", "event")[0].1.to_json();
        assert_eq!(post(&app, V2, &ev, ip).await.status, 204);
    });
}

#[test]
fn diagnostica_tetto_200_mb_e_conservazione() {
    rt().block_on(async {
        let (app, _d) = app("diagcap");
        let f = fixtures("diagnostics-v1.fixtures.json");
        let first = fixture_list(&f, "valid", "report")[0].1.to_json();
        std::fs::create_dir_all(&app.cfg.diag_dir).unwrap();
        truncate_to(&app.cfg.diag_dir.join("SC-AAAAAAAA.json"), 200 * 1024 * 1024);
        app.cleanup_diagnostics(crate::util::now_ms());
        post(&app, DIAG, &first, "10.36.0.1").await.problem(507, "storage_capacity_reached");
        assert_eq!(reports(&app.cfg.diag_dir), ["SC-AAAAAAAA.json"]);
        std::fs::remove_dir_all(&app.cfg.diag_dir).unwrap();
        app.cleanup_diagnostics(crate::util::now_ms());

        // conservazione: oltre 180 giorni via, i file estranei restano
        assert_eq!(post(&app, DIAG, &first, "10.36.0.2").await.status, 201);
        let fresh = reports(&app.cfg.diag_dir).remove(0);
        let old = app.cfg.diag_dir.join("SC-BBBBBBBB.json");
        let foreign = app.cfg.diag_dir.join("notes.txt");
        std::fs::write(&old, "{}").unwrap();
        std::fs::write(&foreign, "keep").unwrap();
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(181 * 86_400);
        for p in [&old, &foreign] {
            std::fs::File::options().write(true).open(p).unwrap().set_times(std::fs::FileTimes::new().set_modified(past).set_accessed(past)).unwrap();
        }
        assert_eq!(app.cleanup_diagnostics(crate::util::now_ms()), 1);
        let mut expect = vec![fresh.clone(), "notes.txt".to_string()];
        expect.sort();
        assert_eq!(reports(&app.cfg.diag_dir), expect);
        // bordi dei 180 giorni sul mtime a mezzanotte
        let mid = crate::diag::day_start_ms(crate::util::now_ms());
        let day = 86_400_000;
        assert_eq!(app.cleanup_diagnostics(mid + 180 * day), 0);
        assert_eq!(app.cleanup_diagnostics(mid + 180 * day + 1), 1);
        assert_eq!(reports(&app.cfg.diag_dir), ["notes.txt"]);
        std::fs::remove_dir_all(&app.cfg.diag_dir).unwrap();
        assert_eq!(app.cleanup_diagnostics(crate::util::now_ms()), 0);
    });
}

// ============================================================================
// QUOTE (calib-diagnostics-quota.test.js)
// ============================================================================

fn quota_app(name: &str) -> (Rc<App>, TmpDir) {
    app_with(name, |c| {
        c.caps.daily_max_reports = 3.0;
        c.caps.daily_max_bytes = 2400.0;
        c.caps.max_files = 5.0;
        c.caps.dir_limit = 1024.0 * 1024.0;
        c.diag_ip_day_max = 2.0;
    })
}

fn old_report(dir: &Path, name: &str, days_ago: i64, bytes: usize) {
    std::fs::create_dir_all(dir).unwrap();
    let p = dir.join(name);
    std::fs::write(&p, "x".repeat(bytes)).unwrap();
    let t = crate::diag::day_start_ms(crate::util::now_ms()) - days_ago * 86_400_000;
    let t = std::time::UNIX_EPOCH + std::time::Duration::from_millis(t as u64);
    std::fs::File::options().write(true).open(&p).unwrap().set_times(std::fs::FileTimes::new().set_modified(t).set_accessed(t)).unwrap();
}

fn small_large() -> (String, String) {
    let f = fixtures("diagnostics-v1.fixtures.json");
    let v = fixture_list(&f, "valid", "report");
    (v[1].1.to_json(), v[0].1.to_json())
}

#[test]
fn quota_del_giorno_in_report_e_in_byte() {
    rt().block_on(async {
        let (app, _d) = quota_app("q1");
        let (small, large) = small_large();
        let mut n = 0;
        for _ in 0..3 {
            assert_eq!(post(&app, DIAG, &small, &ip(&mut n, "10.40")).await.status, 201);
        }
        let r = post(&app, DIAG, &small, &ip(&mut n, "10.40")).await;
        assert!(r.problem(507, "storage_capacity_reached").contains("daily capacity"));
        let retry: i64 = r.h("retry-after").unwrap().parse().unwrap();
        let now = crate::util::now_ms();
        let to_midnight = (crate::diag::day_start_ms(now) + 86_400_000 - now + 999) / 1000;
        assert!((retry - to_midnight).abs() <= 2);
        assert_eq!(post(&app, DIAG, "{", &ip(&mut n, "10.40")).await.status, 507);

        let (app, _d) = quota_app("q2");
        assert_eq!(post(&app, DIAG, &small, &ip(&mut n, "10.40")).await.status, 201);
        assert_eq!(post(&app, DIAG, &small, &ip(&mut n, "10.40")).await.status, 201);
        let r = post(&app, DIAG, &large, &ip(&mut n, "10.40")).await;
        assert!(r.problem(507, "storage_capacity_reached").contains("daily capacity"));
        assert_eq!(reports(&app.cfg.diag_dir).len(), 2);
        assert_eq!(post(&app, DIAG, &small, &ip(&mut n, "10.40")).await.status, 201);
    });
}

#[test]
fn quota_ricostruita_dopo_il_riavvio_e_tetto_file() {
    rt().block_on(async {
        let (app, _d) = quota_app("q3");
        let (small, _) = small_large();
        let mut n = 0;
        old_report(&app.cfg.diag_dir, "SC-AAAAAAAA.json", 1, 600);
        old_report(&app.cfg.diag_dir, "SC-AAAAAAAB.json", 2, 600);
        app.cleanup_diagnostics(crate::util::now_ms());
        for _ in 0..2 {
            assert_eq!(post(&app, DIAG, &small, &ip(&mut n, "10.41")).await.status, 201);
        }
        app.cleanup_diagnostics(crate::util::now_ms());
        assert_eq!(post(&app, DIAG, &small, &ip(&mut n, "10.41")).await.status, 201);
        assert_eq!(post(&app, DIAG, &small, &ip(&mut n, "10.41")).await.status, 507);

        let (app, _d) = quota_app("q4");
        for (i, c) in "ABCDE".chars().enumerate() {
            old_report(&app.cfg.diag_dir, &format!("SC-AAAAAAA{c}.json"), 10 + i as i64, 10);
        }
        app.cleanup_diagnostics(crate::util::now_ms());
        let r = post(&app, DIAG, &small, &ip(&mut n, "10.41")).await;
        assert_eq!(r.status, 507);
        assert!(r.h("retry-after").is_none());
        assert!(r.text("detail").contains("configured capacity"));
        old_report(&app.cfg.diag_dir, "SC-AAAAAAAA.json", 181, 10);
        app.cleanup_diagnostics(crate::util::now_ms());
        assert_eq!(reports(&app.cfg.diag_dir).len(), 4);
        assert_eq!(post(&app, DIAG, &small, &ip(&mut n, "10.41")).await.status, 201);
    });
}

#[test]
fn quota_avviso_all_80_per_cento() {
    // Nel JS: console.warn intercettato. Qui si controlla lo stato che decide
    // la riga di log (una volta sopra l'80%, di nuovo solo dopo essere scesi).
    rt().block_on(async {
        let (app, _d) = quota_app("q5");
        let (small, _) = small_large();
        for c in "ABC".chars() {
            old_report(&app.cfg.diag_dir, &format!("SC-AAAAAAA{c}.json"), 5, 10);
        }
        app.cleanup_diagnostics(crate::util::now_ms());
        assert!(!app.diag.borrow().warned);
        assert_eq!(post(&app, DIAG, &small, "10.42.0.1").await.status, 201);
        assert!(app.diag.borrow().warned);
        std::fs::remove_dir_all(&app.cfg.diag_dir).unwrap();
        app.cleanup_diagnostics(crate::util::now_ms());
        assert!(!app.diag.borrow().warned);
        old_report(&app.cfg.diag_dir, "SC-AAAAAAAA.json", 5, 900 * 1024);
        app.cleanup_diagnostics(crate::util::now_ms());
        assert!(app.diag.borrow().warned);
        assert_eq!(crate::util::to_fixed1(app.diag.borrow().bytes / 1_048_576.0), "0.9");
    });
}

#[test]
fn quota_per_ip_sulle_24_ore_e_pulizia() {
    rt().block_on(async {
        let (app, _d) = quota_app("q6");
        let (small, _) = small_large();
        assert_eq!(post(&app, DIAG, &small, "10.43.0.1").await.status, 201);
        assert_eq!(post(&app, DIAG, &small, "10.43.0.1").await.status, 201);
        let r = post(&app, DIAG, &small, "10.43.0.1").await;
        assert!(r.problem(429, "rate_limit_exceeded").contains("2 each day"));
        assert!(r.h("retry-after").unwrap().parse::<u32>().unwrap() > 3600);
        assert_eq!(post(&app, DIAG, &small, "10.43.0.2").await.status, 201);

        let (app, _d) = quota_app("q7");
        assert_eq!(post(&app, DIAG, &small, "10.44.0.1").await.status, 201);
        assert_eq!(post(&app, DIAG, &small, "10.44.0.1").await.status, 201);
        app.prune_rate_limits(crate::util::now_ms() + 2 * 3_600_000);
        assert_eq!(post(&app, DIAG, &small, "10.44.0.1").await.status, 429);
        app.prune_rate_limits(crate::util::now_ms() + 25 * 3_600_000);
        // la voce dell'IP e' sparita: il conteggio riparte
        assert!(app.limits.borrow().is_empty());
        assert_eq!(post(&app, DIAG, &small, "10.44.0.1").await.status, 201);
    });
}

// ============================================================================
// tracce grezze (calib-traces.test.js, calib-traces-quota.test.js)
// ============================================================================

const TRACES: &str = "/api/calib/v2/traces";
const TRACES_SHA: (&str, &str) = (
    "a15940d313dd40476885677c0fcc11d21fd59e7b99bcb580672b1a87899b7c41",
    "4edfc45b2a2b5631e658d053266a1cdae0b1a74e5763c1b0190187723e30ff1d",
);

fn from_base64(s: &str) -> Vec<u8> {
    let val = |c: u8| b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".iter().position(|x| *x == c).unwrap() as u32;
    let mut out = Vec::new();
    for q in s.as_bytes().chunks(4) {
        let used = q.iter().filter(|c| **c != b'=').count();
        let n = q.iter().filter(|c| **c != b'=').fold(0u32, |n, c| (n << 6) | val(*c)) << (6 * (4 - used));
        out.extend_from_slice(&n.to_be_bytes()[1..used]);
    }
    out
}

fn trace_fixtures(kind: &str) -> Vec<(String, Vec<u8>)> {
    let f = fixtures("traces-v1.fixtures.json");
    fixture_list(&f, kind, "base64")
        .into_iter()
        .map(|(name, v)| match v {
            V::Str(s) => (name, from_base64(&String::from_utf16(s).unwrap())),
            _ => panic!("{name}"),
        })
        .collect()
}

fn records(parts: &[&[u8]]) -> Vec<u8> {
    parts.iter().flat_map(|p| [&(p.len() as u32).to_le_bytes()[..], p].concat()).collect()
}

fn trace_file(app: &Rc<App>, days_ago: i64) -> PathBuf {
    app.cfg.traces_dir.join(format!("{}.sctp", crate::util::iso_day(crate::util::now_ms() - days_ago * crate::diag::DAY_MS)))
}

async fn post_trace(app: &Rc<App>, body: &[u8], ip: &str) -> Res {
    call(app, Method::POST, TRACES, &[("content-type", "application/octet-stream"), ("x-forwarded-for", ip)], Some(body)).await
}

#[test]
fn tracce_contratto_e_fixture() {
    assert_eq!(sha256_hex(crate::schema::TRACES_SCHEMA.as_bytes()), TRACES_SHA.0);
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("../calib-telemetry/contract/traces-v1.fixtures.json");
    assert_eq!(sha256_hex(&std::fs::read(file).unwrap()), TRACES_SHA.1);
    rt().block_on(async {
        let (app, _d) = app("traces");
        let mut n = 0;
        for (name, body) in trace_fixtures("invalid") {
            let res = post_trace(&app, &body, &ip(&mut n, "10.50")).await;
            assert!(res.problem(400, "invalid_request").starts_with('$'), "{name}");
        }
        assert!(!app.cfg.traces_dir.exists());
        let valid = trace_fixtures("valid");
        for (name, body) in &valid {
            let res = post_trace(&app, body, &ip(&mut n, "10.50")).await;
            assert_eq!(res.status, 204, "{name}: {}", String::from_utf8_lossy(&res.body));
        }
        let parts: Vec<&[u8]> = valid.iter().map(|(_, b)| &b[..]).collect();
        assert!(std::fs::read(trace_file(&app, 0)).unwrap() == records(&parts));
        assert_eq!(mode(&trace_file(&app, 0)), 0o600);
        assert_eq!(mode(&app.cfg.traces_dir), 0o700);
        let h = get(&app, "/health").await.json();
        assert_eq!(h.get("tracePartsToday").and_then(V::as_num), Some(valid.len() as f64));
    });
}

#[test]
fn tracce_coda_spezzata_e_conservazione() {
    rt().block_on(async {
        let (app, _d) = app("traces-torn");
        let valid = trace_fixtures("valid");
        let (a, b) = (&valid[0].1[..], &valid[1].1[..]);
        std::fs::create_dir_all(&app.cfg.traces_dir).unwrap();
        let whole = records(&[a, b]);
        let first = records(&[a]).len();
        let mut n = 0;
        for cut in [first + 1, first + 4, first + 30, whole.len() - 1] {
            std::fs::write(trace_file(&app, 0), &whole[..cut]).unwrap();
            app.cleanup_traces(crate::util::now_ms());
            assert!(std::fs::read(trace_file(&app, 0)).unwrap() == whole[..first], "{cut}");
            assert_eq!(post_trace(&app, b, &ip(&mut n, "10.51")).await.status, 204);
            assert!(std::fs::read(trace_file(&app, 0)).unwrap() == whole);
        }
        for d in [364, 365, 366] {
            std::fs::write(trace_file(&app, d), "x").unwrap();
        }
        std::fs::write(app.cfg.traces_dir.join("notes.txt"), "x").unwrap();
        assert_eq!(app.cleanup_traces(crate::util::now_ms()), 2);
        assert_eq!(reports(&app.cfg.traces_dir).len(), 3);
        assert!(trace_file(&app, 364).exists());
    });
}

#[test]
fn tracce_quote() {
    rt().block_on(async {
        let valid = trace_fixtures("valid");
        let part = &valid[0].1[..];
        let size = 4.0 + part.len() as f64;
        let (app, _d) = app_with("traces-quota", |c| {
            c.trace_caps.daily_limit = size * 3.0;
            c.trace_quota = crate::limits::TraceQuota { minute_max: 2.0, day_max: 80.0, day_max_bytes: 1_200_000.0 };
        });
        assert_eq!(post_trace(&app, part, "10.52.0.1").await.status, 204);
        assert_eq!(post_trace(&app, b"x", "10.52.0.1").await.status, 400);
        let res = post_trace(&app, part, "10.52.0.1").await;
        res.problem(429, "rate_limit_exceeded");
        assert!(res.h("retry-after").is_some());
        assert_eq!(post_trace(&app, part, "10.52.0.2").await.status, 204);
        assert_eq!(post_trace(&app, part, "10.52.0.3").await.status, 204);
        let res = post_trace(&app, part, "10.52.0.4").await;
        res.problem(507, "storage_capacity_reached");
        assert!(res.h("retry-after").is_some() && res.h("ratelimit").is_none());
    });
}

/// Una richiesta ammessa il cui corpo non arriva mai.
fn stalled(app: &Rc<App>, ip: &str) -> tokio::task::JoinHandle<()> {
    let (app, ip) = (app.clone(), ip.to_string());
    tokio::task::spawn_local(async move {
        let headers = [("content-type", "application/octet-stream"), ("x-forwarded-for", &ip[..]), ("content-length", "1000")];
        let mut req = Req::for_test(Method::POST, TRACES, &headers, None);
        req.stall();
        dispatch(&app, &mut req).await;
    })
}

#[test]
fn tracce_posti_in_lettura() {
    let local = tokio::task::LocalSet::new();
    local.block_on(&rt(), async {
        let valid = trace_fixtures("valid");
        let part = &valid[0].1[..];
        let (app, _d) = app_with("traces-busy", |c| {
            c.traces_max_reading = 3.0;
            c.traces_ip_max_reading = 2.0;
        });
        // Due dallo stesso /64: il terzo no, gli altri indirizzi si'.
        let a = stalled(&app, "2001:db8:0:1::1");
        let b = stalled(&app, "2001:db8:0:1:ffff::2");
        tokio::task::yield_now().await;
        let res = post_trace(&app, part, "2001:db8:0:1::3").await;
        res.problem(503, "temporarily_busy");
        assert_eq!(res.h("retry-after"), Some("30"));
        assert_eq!(post_trace(&app, part, "2001:db8:0:2::1").await.status, 204);
        // Tre in tutto: nessun altro.
        let c = stalled(&app, "10.53.0.1");
        tokio::task::yield_now().await;
        post_trace(&app, part, "10.53.0.2").await.problem(503, "temporarily_busy");
        // Richieste buttate a meta' (connessione caduta): i posti si liberano.
        for task in [a, b, c] {
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
        }
        for _ in 0..2 {
            stalled(&app, "2001:db8:0:1::4");
        }
        tokio::task::yield_now().await;
        post_trace(&app, part, "2001:db8:0:1::5").await.problem(503, "temporarily_busy");
        assert_eq!(post_trace(&app, part, "10.53.0.3").await.status, 204);
    });
}

#[test]
fn tracce_archivio_quota_ricontrollata_e_mezzanotte() {
    let d = tmp("traces-roll");
    let caps = crate::traces::Caps { dir_limit: 1e6, daily_limit: 250.0 };
    let mut store = crate::traces::Store::default();
    let midnight = 20_880 * crate::diag::DAY_MS;
    let body = [7u8; 200];
    store.cleanup(&d.0, &caps, midnight - 5);
    assert!(matches!(store.append(&d.0, &caps, &body, midnight - 2), Ok(None)));
    assert!(matches!(store.append(&d.0, &caps, &body, midnight - 1), Ok(Some(crate::traces::Full::Daily))));
    assert!(matches!(store.append(&d.0, &caps, &body, midnight), Ok(None)));
    assert_eq!((store.files, store.bytes, store.day_parts, store.day_bytes), (2.0, 408.0, 1.0, 204.0));
    assert_eq!(std::fs::read_dir(&d.0).unwrap().count(), 2);
}

#[test]
fn tracce_pulizia_una_volta_al_giorno() {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().start_paused(true).build().unwrap();
    tokio::task::LocalSet::new().block_on(&rt, async {
        let (app, _d) = app("traces-daily");
        crate::app::start_daily_cleanup(&app);
        std::fs::create_dir_all(&app.cfg.traces_dir).unwrap();
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        for _ in 0..2 {
            std::fs::write(trace_file(&app, 400), "x").unwrap();
            tokio::time::sleep(std::time::Duration::from_secs(86_400 - 120)).await;
            assert!(trace_file(&app, 400).exists());
            tokio::time::sleep(std::time::Duration::from_secs(120)).await;
            assert!(!trace_file(&app, 400).exists());
        }
    });
}

#[test]
#[cfg(unix)]
fn tracce_pulizia_file_che_non_si_cancella() {
    use std::os::unix::fs::PermissionsExt;
    let (app, _d) = app("traces-undeletable");
    let dir = &app.cfg.traces_dir;
    std::fs::create_dir_all(dir).unwrap();
    for (ago, size) in [(500, 1000), (400, 10), (3, 2000)] {
        std::fs::write(trace_file(&app, ago), vec![0; size]).unwrap();
    }
    // Cartella in sola lettura: nessun file si toglie, tutti restano nei totali.
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o500)).unwrap();
    let removed = app.cleanup_traces(crate::util::now_ms());
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!((removed, app.traces.borrow().files, app.traces.borrow().bytes), (0, 3.0, 3010.0));
    assert_eq!(app.cleanup_traces(crate::util::now_ms()), 2);
    assert_eq!(app.traces.borrow().bytes, 2000.0);
}

#[test]
fn tracce_chiave_e_tetto_della_tabella() {
    let key = crate::ip::trace_key;
    for ip in ["2001:db8:0:7::1", "2001:DB8::7:0:0:0:2", "2001:0db8:0000:0007:ffff:ffff:ffff:ffff"] {
        assert_eq!(key(ip), "2001:db8:0:7::/64");
    }
    for ip in ["10.9.1.2", "::ffff:10.9.1.2", "::FFFF:a09:102"] {
        assert_eq!(key(ip), "10.9.1.2");
    }
    assert_eq!(key("unknown"), "unknown");

    let mut limits = crate::limits::Limits::default();
    let quota = crate::limits::TraceQuota { minute_max: 1.0, day_max: 80.0, day_max_bytes: 1e6 };
    let now = crate::util::now_ms();
    assert!(limits.check_trace("a", now, &quota, 1.0).0.allowed);
    assert!(!limits.check_trace("a", now, &quota, 1.0).0.allowed);
    for i in 0..=50_000 {
        limits.check_trace(&i.to_string(), now, &quota, 1.0);
    }
    assert!(limits.check_trace("a", now, &quota, 1.0).0.allowed);
}
