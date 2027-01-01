//! La catena di server.js, nello stesso ordine di Express:
//!
//! 1. header di sicurezza
//! 2. CORS su `/api/calib/v1` e `/api/calib/v2` (OPTIONS → 204)
//! 3. v1: quota per IP prima del parse, 415 se non e' JSON
//! 4. v2 eventi: quota, 415, parser da 4 KB
//! 5. diagnostica: capienza (507), quota, 415, parser da 512 KB
//! 6. tracce grezze: tutto nella route (`post_trace`), corpo binario
//! 7. parser globale da 8 KB
//! 8. route; 404 problem sotto `/api/calib`; route di test; 404 di Express
//!
//! Gli errori del parser passano dall'error handler globale (log senza
//! input del client, problem JSON con lo status giusto).

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::time::{Duration, Instant};

use hyper::Method;

use crate::body::{is_json, is_type, parse_json};
use crate::config::Config;
use crate::diag::{DAY_MS, Store, save_report};
use crate::http::{BodyError, Req, Resp};
use crate::js::{JStr, Out, V, jstr, obj_set};
use crate::jsonl::{Jsonl, Stat};
use crate::limits::{Bucket, DIAG, EVENTS, Limits, POST, RateState, trace_headers};
use crate::schema::Contracts;
use crate::traces::{BODY_MAX, Full, seconds_to_midnight};
use crate::util::{iso_day, iso_ms, js_num, now_ms};

const DATA_SIZE_LIMIT: u64 = 50 * 1024 * 1024;
const DATA_V2_SIZE_LIMIT: u64 = 50 * 1024 * 1024;
const GLOBAL_BODY_LIMIT: usize = 8 * 1024;
const V2_BODY_LIMIT: usize = 4 * 1024;
const DIAG_BODY_LIMIT: usize = 512 * 1024;
const PRUNE_EVERY: Duration = Duration::from_secs(5 * 60);

const ALLOWED_ORIGINS: &[&str] = &["https://martino-vigiani.github.io", "http://localhost:8741", "http://127.0.0.1:8741"];

const SECURITY_HEADERS: &[(&str, &str)] = &[
    ("x-content-type-options", "nosniff"),
    ("x-frame-options", "DENY"),
    ("x-xss-protection", "0"),
    ("referrer-policy", "strict-origin-when-cross-origin"),
    ("permissions-policy", "camera=(), microphone=(), geolocation=()"),
];

pub struct App {
    pub cfg: Config,
    pub contracts: Contracts,
    pub limits: RefCell<Limits>,
    pub diag: RefCell<Store>,
    pub traces: RefCell<crate::traces::Store>,
    /// Corpi di tracce che si stanno leggendo, per indirizzo (tetto alla memoria).
    traces_reading: RefCell<HashMap<String, u32>>,
    /// sessions.jsonl e events-v2.jsonl: descrittore in append e righe in memoria.
    pub sessions: RefCell<Jsonl>,
    pub events: RefCell<Jsonl>,
    pub started: Instant,
    /// C'e' gia' un timer di pulizia delle quote in attesa.
    prune_armed: Cell<bool>,
}

impl App {
    pub fn new(cfg: Config, contracts: Contracts) -> App {
        let (sessions, events) = (cfg.data_path.clone(), cfg.data_v2_path.clone());
        App {
            cfg,
            contracts,
            limits: RefCell::new(Limits::default()),
            diag: RefCell::new(Store::default()),
            traces: RefCell::new(crate::traces::Store::default()),
            traces_reading: RefCell::new(HashMap::new()),
            sessions: RefCell::new(Jsonl::new(sessions)),
            events: RefCell::new(Jsonl::new(events)),
            started: Instant::now(),
            prune_armed: Cell::new(false),
        }
    }

    /// `cleanupDiagnostics(now)`.
    pub fn cleanup_diagnostics(&self, now: i64) -> u64 {
        self.diag.borrow_mut().cleanup(&self.cfg.diag_dir, &self.cfg.caps, now)
    }

    /// `cleanupTraces(now)`.
    pub fn cleanup_traces(&self, now: i64) -> u64 {
        self.traces.borrow_mut().cleanup(&self.cfg.traces_dir, &self.cfg.trace_caps, now)
    }

    /// `pruneRateLimits(now)`.
    pub fn prune_rate_limits(&self, now: i64) {
        self.limits.borrow_mut().prune(now);
    }

    /// In Node un `setInterval` ogni 5 minuti per sempre; qui un timer
    /// esiste solo finche' le mappe delle quote hanno voci (gli IP restano
    /// in memoria al piu' fino al giro di pulizia, come promesso nel README).
    fn arm_prune(self: &Rc<Self>) {
        if !self.cfg.timers || self.prune_armed.get() {
            return;
        }
        self.prune_armed.set(true);
        let app = self.clone();
        tokio::task::spawn_local(async move {
            loop {
                tokio::time::sleep(PRUNE_EVERY).await;
                app.prune_rate_limits(now_ms());
                if app.limits.borrow().is_empty() {
                    break;
                }
            }
            app.prune_armed.set(false);
        });
    }
}

// ============================================================================
// ROUTING COME EXPRESS 5
// ============================================================================

/// `app.use('/prefisso', ...)`: prefisso senza distinzione maiuscole che
/// finisce su un confine di segmento.
fn mount(path: &str, prefix: &str) -> bool {
    let (p, pre) = (path.as_bytes(), prefix.as_bytes());
    p.len() >= pre.len() && p[..pre.len()].eq_ignore_ascii_case(pre) && (p.len() == pre.len() || p[pre.len()] == b'/')
}

/// `app.post('/x', ...)`: uguaglianza senza maiuscole, slash finale opzionale.
fn route_is(path: &str, route: &str) -> bool {
    let p = if path.len() > 1 { path.strip_suffix('/').unwrap_or(path) } else { path };
    p.eq_ignore_ascii_case(route)
}

// ============================================================================
// RISPOSTE
// ============================================================================

/// `sendProblem`: RFC 9457 con `error` come alias di `detail`.
fn problem(status: u16, code: &str, title: &str, detail: &[u16], resolution: &str) -> Resp {
    let body = Out::obj()
        .str("type", &format!("https://subralabs.com/developers.html#{code}"))
        .str("title", title)
        .num("status", f64::from(status))
        .jstr("detail", detail)
        .str("code", code)
        .str("resolution", resolution)
        .jstr("error", detail)
        .end();
    Resp::json(status, "application/problem+json; charset=utf-8", body)
}

fn unsupported_media() -> Resp {
    problem(
        415,
        "unsupported_media_type",
        "Unsupported request encoding",
        &jstr("The request body uses a content type, charset, or content encoding that this endpoint does not support."),
        "Send uncompressed application/json encoded as UTF-8.",
    )
}

fn internal(detail: &str, resolution: &str) -> Resp {
    problem(500, "internal_error", "Telemetry service error", &jstr(detail), resolution)
}

fn too_many(req: &mut Req, s: &RateState, detail: String, resolution: String) -> Resp {
    req.set("retry-after", js_num(s.reset_seconds));
    problem(429, "rate_limit_exceeded", "Submission rate limit exceeded", &jstr(&detail), &resolution)
}

fn set_rate_headers(req: &mut Req, b: &Bucket, s: &RateState) {
    for (k, v) in b.headers(s) {
        req.set(k, v);
    }
}

fn storage_full_jsonl() -> Resp {
    problem(
        507,
        "storage_capacity_reached",
        "Telemetry storage capacity reached",
        &jstr("The calibration telemetry store is temporarily at its configured capacity."),
        "Do not retry automatically. Continue using the calibrator without telemetry.",
    )
}

/// Error handler globale per gli errori di body-parser.
fn body_error(req: &Req, e: BodyError) -> Resp {
    crate::log_error!("[unhandled] {} {}", e.kind, e.status);
    match e.status {
        413 => {
            let limit = if req.path.starts_with("/api/calib/v2/diagnostics") {
                "512 KB"
            } else if req.path.starts_with("/api/calib/v2/") {
                "4 KB"
            } else {
                "8 KB"
            };
            problem(
                413,
                "payload_too_large",
                "Calibration payload too large",
                &jstr(&format!("The JSON request body exceeds the {limit} limit.")),
                &format!("Send only the documented calibration fields and keep the body under {limit}."),
            )
        }
        415 => unsupported_media(),
        400..=499 => problem(
            400,
            "invalid_request",
            "Invalid JSON request",
            &jstr("The request body is not valid JSON."),
            "Send a valid application/json object matching the schema at /openapi.json.",
        ),
        _ => internal("The service could not process the request.", "Do not retry immediately. Continue using the calibrator without telemetry."),
    }
}

// ============================================================================
// PIPELINE
// ============================================================================

/// Una richiesta dall'inizio alla fine. Il body non letto si scarta prima
/// di rispondere (come Node), cosi' il client vede la risposta.
pub async fn dispatch(app: &Rc<App>, req: &mut Req) -> Resp {
    let resp = pipeline(app, req).await;
    req.drain().await;
    resp
}

async fn pipeline(app: &Rc<App>, req: &mut Req) -> Resp {
    for &(k, v) in SECURITY_HEADERS {
        req.set(k, v.to_string());
    }
    let path = req.path.clone();
    let post = req.method == Method::POST;

    // CORS (v1 e v2 hanno le stesse origini e gli stessi header)
    if mount(&path, "/api/calib/v1") || mount(&path, "/api/calib/v2") {
        if let Some(origin) = req.header("origin")
            && ALLOWED_ORIGINS.contains(&origin.as_str())
        {
            req.set("access-control-allow-origin", origin);
            req.set("access-control-allow-methods", "POST, OPTIONS".into());
            req.set("access-control-allow-headers", "Content-Type".into());
            req.set(
                "access-control-expose-headers",
                "RateLimit-Policy, RateLimit, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After".into(),
            );
            req.set("vary", "Origin".into());
        }
        if req.method == Method::OPTIONS {
            return Resp::empty(204);
        }
    }

    if post && route_is(&path, "/api/calib/v2/traces") {
        return post_trace(app, req).await;
    }

    let ip = client_ip;

    let mut limit = GLOBAL_BODY_LIMIT;
    if mount(&path, "/api/calib/v1/sessions") && post {
        let ip = ip(req);
        let s = app.limits.borrow_mut().check_post(&ip, now_ms());
        app.arm_prune();
        set_rate_headers(req, &POST, &s);
        if !s.allowed {
            let detail = "No more than 10 calibration sessions can be submitted per IP address each minute.".to_string();
            let resolution = format!("Wait {} seconds before retrying.", js_num(s.reset_seconds));
            return too_many(req, &s, detail, resolution);
        }
        if is_json(req) != Some(true) {
            return unsupported_media();
        }
    }
    if mount(&path, "/api/calib/v2/events") {
        if post {
            let ip = ip(req);
            let s = app.limits.borrow_mut().check_event(&ip, now_ms());
            app.arm_prune();
            set_rate_headers(req, &EVENTS, &s);
            if !s.allowed {
                let detail = format!("No more than {} calibration events can be submitted per IP address each minute.", EVENTS.max);
                let resolution = format!("Wait {} seconds before retrying.", js_num(s.reset_seconds));
                return too_many(req, &s, detail, resolution);
            }
            if is_json(req) != Some(true) {
                return unsupported_media();
            }
        }
        limit = V2_BODY_LIMIT;
    }
    if mount(&path, "/api/calib/v2/diagnostics") {
        if post {
            if let Some(r) = diag_capacity(app, req, now_ms(), 0.0) {
                return r;
            }
            let ip = ip(req);
            let s = app.limits.borrow_mut().check_diag(&ip, now_ms(), app.cfg.diag_ip_day_max);
            app.arm_prune();
            set_rate_headers(req, &DIAG, &s);
            if !s.allowed {
                let detail = format!(
                    "No more than {} diagnostic reports can be submitted per IP address each hour, and {} each day.",
                    DIAG.max,
                    js_num(app.cfg.diag_ip_day_max)
                );
                let resolution = format!("Wait {} seconds before retrying, or download the report and attach it to the issue.", js_num(s.reset_seconds));
                return too_many(req, &s, detail, resolution);
            }
            if is_json(req) != Some(true) {
                return unsupported_media();
            }
        }
        limit = DIAG_BODY_LIMIT;
    }

    // express.json: undefined se il parser salta la richiesta.
    let body = match parse_json(req, limit).await {
        Ok(b) => b,
        Err(e) => return body_error(req, e),
    };

    if post && route_is(&path, "/api/calib/v1/sessions") {
        return post_session(app, body.as_ref());
    }
    if post && route_is(&path, "/api/calib/v2/events") {
        return post_event(app, body);
    }
    if post && route_is(&path, "/api/calib/v2/diagnostics") {
        return post_diagnostics(app, req, body);
    }
    let get = req.method == Method::GET || req.method == Method::HEAD;
    if get && route_is(&path, "/api/calib/health") {
        return Resp::json(200, "application/json; charset=utf-8", r#"{"status":"ok"}"#.into());
    }
    if get && route_is(&path, "/health") {
        return health(app);
    }
    if mount(&path, "/api/calib") {
        let mut detail = format!("No calibration API endpoint matches {} ", req.method).encode_utf16().collect::<JStr>();
        // originalUrl: byte grezzi letti come latin1 da Node.
        detail.extend(req.url.chars().map(|c| c as u16));
        detail.push(u16::from(b'.'));
        return problem(404, "endpoint_not_found", "Calibration API endpoint not found", &detail, "Use one of the endpoints published at /openapi.json.");
    }
    if app.cfg.test_routes && post && route_is(&path, "/__test/throw-500") {
        return throw_500(body.as_ref());
    }

    // Risposta automatica del router a OPTIONS sulle route che combaciano.
    if req.method == Method::OPTIONS {
        let allow = if route_is(&path, "/health") {
            Some("GET, HEAD")
        } else if app.cfg.test_routes && route_is(&path, "/__test/throw-500") {
            Some("POST")
        } else {
            None
        };
        if let Some(allow) = allow {
            return Resp::raw(
                200,
                vec![
                    ("allow", allow.into()),
                    ("content-type", "text/plain".into()),
                    ("x-content-type-options", "nosniff".into()),
                ],
                allow.into(),
            );
        }
    }

    // 404 di finalhandler
    let msg = format!("Cannot {} {}", req.method, crate::util::encode_url(&path));
    let html = crate::util::escape_html(&msg).replace('\n', "<br>").replace("  ", " &nbsp;");
    let doc = format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Error</title>\n</head>\n<body>\n<pre>{html}</pre>\n</body>\n</html>\n"
    );
    Resp::raw(
        404,
        vec![
            ("content-security-policy", "default-src 'none'".into()),
            ("x-content-type-options", "nosniff".into()),
            ("content-type", "text/html; charset=utf-8".into()),
        ],
        doc,
    )
}

// ============================================================================
// ROUTE
// ============================================================================

/// `fs.statSync(path).size >= limit`: Err(risposta) se pieno o illeggibile,
/// altrimenti lo stat (riusato dall'append).
fn jsonl_room(file: &Jsonl, limit: u64, tag: &str) -> Result<Stat, Resp> {
    match file.stat() {
        Ok(Some(m)) if m.len() >= limit => Err(storage_full_jsonl()),
        Ok(st) => Ok(st),
        Err(e) => {
            crate::log_error!("[calib-telemetry] {tag}stat error: {}", crate::util::node_fs_message(&e, "stat", file.path()));
            Err(internal("The service could not inspect its storage.", "Do not retry immediately. Continue using the calibrator without telemetry."))
        }
    }
}

/// POST /api/calib/v1/sessions
fn post_session(app: &App, body: Option<&V>) -> Resp {
    if let Some(e) = crate::v1::validate(body) {
        return problem(
            400,
            "invalid_request",
            "Invalid calibration session",
            &e,
            "Correct the request body to match the schema published at /openapi.json, then retry.",
        );
    }
    let mut file = app.sessions.borrow_mut();
    let st = match jsonl_room(&file, DATA_SIZE_LIMIT, "") {
        Ok(st) => st,
        Err(r) => return r,
    };
    let Some(body) = body else { return Resp::empty(204) };
    let line = crate::v1::record(body, &iso_ms(now_ms()));
    if let Err(msg) = file.append(&st, &line) {
        crate::log_error!("[calib-telemetry] write error: {msg}");
        return internal("The service could not store the calibration session.", "Do not retry immediately. Continue using the calibrator without telemetry.");
    }
    Resp::empty(204)
}

/// POST /api/calib/v2/events
fn post_event(app: &App, body: Option<V>) -> Resp {
    let err = match &body {
        Some(v) => app.contracts.validate_event_v2(v),
        None => Some(jstr("$: unknown type")),
    };
    if let Some(e) = err {
        return problem(400, "invalid_request", "Invalid calibration event", &e, "Correct the request body to match CalibrationEventV2 in /openapi.json, then retry.");
    }
    let mut file = app.events.borrow_mut();
    let st = match jsonl_room(&file, DATA_V2_SIZE_LIMIT, "v2 ") {
        Ok(st) => st,
        Err(r) => return r,
    };
    let Some(mut record) = body else { return Resp::empty(204) };
    obj_set(&mut record, "receivedDay", V::Str(jstr(&iso_day(now_ms()))));
    if let Err(msg) = file.append(&st, &record.to_json()) {
        crate::log_error!("[calib-telemetry] v2 write error: {msg}");
        return internal("The service could not store the calibration event.", "Do not retry immediately. Continue using the calibrator without telemetry.");
    }
    Resp::empty(204)
}

/// `diagCapacityProblem`: 507 se la cartella e' al tetto o la quota di oggi
/// e' finita (`bytes` = il record da scrivere, 0 prima del parse).
fn diag_capacity(app: &App, req: &mut Req, now: i64, bytes: f64) -> Option<Resp> {
    let caps = &app.cfg.caps;
    let mut store = app.diag.borrow_mut();
    store.roll_day(now);
    if store.bytes + bytes > caps.dir_limit || store.count >= caps.max_files {
        return Some(problem(
            507,
            "storage_capacity_reached",
            "Diagnostic storage capacity reached",
            &jstr("The diagnostic report store is temporarily at its configured capacity."),
            "Do not retry automatically. Download the report and attach it to the issue instead.",
        ));
    }
    if store.day_count >= caps.daily_max_reports || store.day_bytes + bytes > caps.daily_max_bytes {
        let retry = (((store.day + DAY_MS - now) as f64) / 1000.0).ceil().max(1.0);
        req.set("retry-after", js_num(retry));
        return Some(problem(
            507,
            "storage_capacity_reached",
            "Diagnostic storage capacity reached",
            &jstr("The diagnostic report store has reached its daily capacity."),
            "Do not retry automatically. Download the report and attach it to the issue instead, or send it after midnight UTC.",
        ));
    }
    None
}

/// POST /api/calib/v2/diagnostics
fn post_diagnostics(app: &App, req: &mut Req, body: Option<V>) -> Resp {
    let err = match &body {
        Some(v) => app.contracts.validate_diagnostics(v),
        None => Some(jstr("$: must be object")),
    };
    if let Some(e) = err {
        return problem(400, "invalid_request", "Invalid diagnostic report", &e, "Correct the request body to match DiagnosticsReportV1, then retry.");
    }
    let Some(mut record) = body else { return Resp::empty(204) };
    let now = now_ms();
    obj_set(&mut record, "receivedDay", V::Str(jstr(&iso_day(now))));
    let mut text = record.to_json();
    text.push('\n');
    drop(record);
    let bytes = text.len() as f64;
    if let Some(r) = diag_capacity(app, req, now, bytes) {
        return r;
    }
    let code = match save_report(&app.cfg.diag_dir, text.as_bytes(), now) {
        Ok(c) => c,
        Err(crate::diag::FsError(code)) => {
            crate::log_error!("[calib-telemetry] diagnostics write error: {code}");
            return internal(
                "The service could not store the diagnostic report.",
                "Do not retry immediately. Download the report and attach it to the issue instead.",
            );
        }
    };
    {
        let mut store = app.diag.borrow_mut();
        store.bytes += bytes;
        store.count += 1.0;
        store.day_bytes += bytes;
        store.day_count += 1.0;
        store.warn_usage(&app.cfg.caps);
    }
    Resp::json(201, "application/json; charset=utf-8", Out::obj().str("code", &code).end())
}

/// Chiave di tutti i limiti per indirizzo (`getClientIp`).
fn client_ip(req: &Req) -> String {
    crate::ip::limit_key(&crate::ip::client_ip(&req.remote.to_string(), req.header("x-forwarded-for").as_deref()))
}

fn trace_full(req: &mut Req, full: Full, now: i64) -> Resp {
    let detail = match full {
        Full::Daily => {
            req.set("retry-after", js_num(seconds_to_midnight(now)));
            "The trace store has reached its daily capacity."
        }
        Full::Folder => "The trace store is temporarily at its configured capacity.",
    };
    problem(
        507,
        "storage_capacity_reached",
        "Trace storage capacity reached",
        &jstr(detail),
        "Do not retry automatically. Continue using the calibrator without sending traces.",
    )
}

/// Un posto fra i corpi in lettura: si libera anche se la connessione cade e
/// il future viene buttato a meta'.
struct Reading<'a> {
    slots: &'a RefCell<HashMap<String, u32>>,
    ip: &'a str,
}

impl<'a> Reading<'a> {
    /// None se sono gia' occupati tutti i posti, o tutti quelli dell'indirizzo.
    fn take(app: &'a App, ip: &'a str) -> Option<Self> {
        let mut slots = app.traces_reading.borrow_mut();
        let mine = slots.get(ip).copied().unwrap_or(0);
        if f64::from(slots.values().sum::<u32>()) >= app.cfg.traces_max_reading || f64::from(mine) >= app.cfg.traces_ip_max_reading {
            return None;
        }
        slots.insert(ip.to_string(), mine + 1);
        Some(Reading { slots: &app.traces_reading, ip })
    }
}

impl Drop for Reading<'_> {
    fn drop(&mut self) {
        let mut slots = self.slots.borrow_mut();
        if let Some(n) = slots.get_mut(self.ip) {
            *n -= 1;
            if *n == 0 {
                slots.remove(self.ip);
            }
        }
    }
}

/// POST /api/calib/v2/traces. Ordine: origine, tipo, tetti dell'archivio,
/// quota per IP, dimensione, contenuto (docs/raw-traces.md, sezione 8).
async fn post_trace(app: &Rc<App>, req: &mut Req) -> Resp {
    if req.header("origin").is_some_and(|o| !ALLOWED_ORIGINS.contains(&o.as_str())) {
        return problem(403, "origin_not_allowed", "Origin not allowed", &jstr("Traces are accepted only from the calibrator page."), "Do not retry.");
    }
    let identity = req.header("content-encoding").is_none_or(|e| e.is_empty() || e.eq_ignore_ascii_case("identity"));
    if is_type(req, "application/octet-stream") != Some(true) || !identity {
        return problem(
            415,
            "unsupported_media_type",
            "Unsupported request encoding",
            &jstr("A trace part must be sent as application/octet-stream without a content encoding."),
            "Send the binary part unchanged as application/octet-stream.",
        );
    }

    // Lunghezza dichiarata, o il massimo se non c'e' (chunked).
    let max = BODY_MAX as f64;
    let declared = req.header("content-length").and_then(|v| crate::util::js_number(&v)).filter(|n| n.is_finite());
    let reserve = declared.map_or(max, |n| n.min(max));
    let now = now_ms();
    let full = app.traces.borrow_mut().capacity(&app.cfg.trace_caps, now, if declared.is_some() { reserve } else { 0.0 });
    if let Some(full) = full {
        return trace_full(req, full, now);
    }

    let ip = client_ip(req);
    let quota = &app.cfg.trace_quota;
    let (state, hit) = app.limits.borrow_mut().check_trace(&ip, now_ms(), quota, reserve);
    app.arm_prune();
    for (k, v) in trace_headers(quota, &state) {
        req.set(k, v);
    }
    if !state.allowed {
        let detail = format!(
            "No more than {} trace parts can be submitted per IP address each minute, and {} parts or {} MB each day.",
            js_num(quota.minute_max),
            js_num(quota.day_max),
            js_num(quota.day_max_bytes / 1e6)
        );
        let resolution = format!("Wait {} seconds before retrying.", js_num(state.reset_seconds));
        return too_many(req, &state, detail, resolution);
    }

    let Some(reading) = Reading::take(app, &ip) else {
        app.limits.borrow_mut().set_trace_bytes(&ip, hit, 0.0); // non si legge niente
        req.set("retry-after", "30".into());
        return problem(
            503,
            "temporarily_busy",
            "Trace service busy",
            &jstr("Too many trace parts are being received at the same time."),
            "Retry once after 30 seconds.",
        );
    };
    let read = if declared.is_some_and(|n| n > max) {
        Err(crate::body::too_large())
    } else {
        req.limit_time(Duration::from_millis(app.cfg.traces_body_timeout_ms as u64));
        req.read_raw(BODY_MAX).await
    };
    drop(reading);
    let body = match read {
        Ok(b) => b,
        Err(BodyError { status: 413, .. }) => {
            return problem(
                413,
                "payload_too_large",
                "Calibration payload too large",
                &jstr("The trace part exceeds the 1,000,000 byte limit."),
                "Send traces in parts of at most 12,000 reports.",
            );
        }
        Err(BodyError { status: 408, .. }) => {
            req.set("connection", "close".into());
            return problem(408, "request_timeout", "Request timeout", &jstr("The trace part was not received in time."), "Retry once after 30 seconds.");
        }
        Err(_) => return Resp::empty(400), // connessione caduta: nessuno la legge
    };
    app.limits.borrow_mut().set_trace_bytes(&ip, hit, body.len() as f64);

    if let Some(e) = crate::traces::validate_part(&app.contracts, &body) {
        return problem(400, "invalid_request", "Invalid calibration trace", &e, "Correct the request body to match docs/raw-traces.md, then retry.");
    }
    let now = now_ms();
    let saved = app.traces.borrow_mut().append(&app.cfg.traces_dir, &app.cfg.trace_caps, &body, now);
    match saved {
        Ok(None) => Resp::empty(204),
        Ok(Some(full)) => trace_full(req, full, now),
        Err(crate::diag::FsError(code)) => {
            // Solo il codice: la riga di log di una parte non deve dire altro.
            crate::log_error!("[calib-telemetry] trace write error: {code}");
            if code == "ENOSPC" || code == "EDQUOT" {
                return trace_full(req, Full::Folder, now);
            }
            internal("The service could not store the trace part.", "Do not retry immediately. Continue using the calibrator without telemetry.")
        }
    }
}

/// GET /health — salute completa, solo locale (nginx non la espone).
fn health(app: &App) -> Resp {
    let mut traces = app.traces.borrow_mut();
    traces.roll(now_ms());
    let body = Out::obj()
        .str("status", "ok")
        .num("uptime", app.started.elapsed().as_secs_f64())
        .num("sessionLines", app.sessions.borrow_mut().lines())
        .num("eventV2Lines", app.events.borrow_mut().lines())
        .num("diagnosticReports", app.diag.borrow().count)
        .num("traceDays", traces.files)
        .num("traceBytes", traces.bytes)
        .num("tracePartsToday", traces.day_parts)
        .num("traceBytesToday", traces.day_bytes)
        .end();
    Resp::json(200, "application/json; charset=utf-8", body)
}

/// `String(v)` di JS per il messaggio della route di test.
fn js_string(v: Option<&V>) -> String {
    match v {
        None => "undefined".into(),
        Some(V::Null) => "null".into(),
        Some(V::Bool(b)) => b.to_string(),
        Some(V::Num(n)) => js_num(*n),
        Some(V::Str(s)) => String::from_utf16_lossy(s),
        Some(V::Arr(a)) => a
            .iter()
            .map(|x| if matches!(x, V::Null) { String::new() } else { js_string(Some(x)) })
            .collect::<Vec<_>>()
            .join(","),
        Some(V::Obj(_)) => "[object Object]".into(),
    }
}

/// `sanitizeForLog`: caratteri di controllo → spazio, al piu' 500 unita'.
fn sanitize_for_log(s: &str) -> String {
    let clean: String = s.chars().map(|c| if (c as u32) < 0x20 || c == '\u{7f}' { ' ' } else { c }).collect();
    let units: Vec<u16> = clean.encode_utf16().take(500).collect();
    String::from_utf16_lossy(&units)
}

/// POST /__test/throw-500 (solo NODE_ENV=test): un 5xx vero che passa
/// dall'error handler, con il messaggio sanificato nel log.
fn throw_500(body: Option<&V>) -> Resp {
    let injected = match body {
        Some(b @ V::Obj(_)) => js_string(b.get("injected")),
        Some(other) if crate::js::truthy(Some(other)) => "undefined".into(),
        Some(other) => js_string(Some(other)),
        None => "undefined".into(),
    };
    let message = format!("boom: {injected}");
    let stack = format!("Error: {message}\n    at /__test/throw-500");
    crate::log_error!("[unhandled] Error 500 {} {}", sanitize_for_log(&message), sanitize_for_log(&stack));
    internal("The service could not process the request.", "Do not retry immediately. Continue using the calibrator without telemetry.")
}

// ============================================================================
// TIMER
// ============================================================================

/// Pulizia dei report e delle tracce: all'avvio e poi una volta al giorno (in Node un
/// `setInterval` di 24 ore dall'avvio).
pub fn start_daily_cleanup(app: &Rc<App>) {
    let app = app.clone();
    tokio::task::spawn_local(async move {
        let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + Duration::from_millis(DAY_MS as u64), Duration::from_millis(DAY_MS as u64));
        loop {
            tick.tick().await;
            app.cleanup_diagnostics(now_ms());
            app.cleanup_traces(now_ms());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mount_e_route_come_express() {
        assert!(mount("/api/calib/v1", "/api/calib/v1"));
        assert!(mount("/API/Calib/V1/x", "/api/calib/v1"));
        assert!(!mount("/api/calib/v1x", "/api/calib/v1"));
        assert!(route_is("/api/calib/health/", "/api/calib/health"));
        assert!(!route_is("/api/calib/health//", "/api/calib/health"));
        assert!(!route_is("//api/calib/health", "/api/calib/health"));
    }
}
