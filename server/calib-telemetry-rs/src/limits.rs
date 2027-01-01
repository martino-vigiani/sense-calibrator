//! Rate limit in memoria per IP, come in server.js: quattro bucket separati
//! (v1 10/min, eventi v2 30/min, report diagnostici 3/ora e
//! `DIAG_IP_DAY_MAX`/giorno, tracce per minuto, giorno e byte), applicati prima del parse del body. Una
//! mappa che supera 50.000 chiavi si svuota (`capMap`).

use std::collections::HashMap;

use crate::util::js_num;

pub const POST_RATE_WINDOW_MS: i64 = 60 * 1000;
pub const POST_RATE_MAX: usize = 10;
pub const EVENT_RATE_WINDOW_MS: i64 = 60 * 1000;
pub const EVENT_RATE_MAX: usize = 30;
pub const DIAG_RATE_WINDOW_MS: i64 = 60 * 60 * 1000;
pub const DIAG_RATE_MAX: usize = 3;
pub const DIAG_IP_DAY_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;
const RATE_LIMIT_MAX_KEYS: usize = 50_000;

/// Esito di un controllo (`{ allowed, remaining, resetSeconds }`).
pub struct RateState {
    pub allowed: bool,
    pub remaining: f64,
    pub reset_seconds: f64,
}

pub struct Bucket {
    pub policy: &'static str,
    pub max: usize,
    pub window_ms: i64,
}

pub const POST: Bucket = Bucket { policy: "calibration-submissions", max: POST_RATE_MAX, window_ms: POST_RATE_WINDOW_MS };
pub const EVENTS: Bucket = Bucket { policy: "calibration-events", max: EVENT_RATE_MAX, window_ms: EVENT_RATE_WINDOW_MS };
pub const DIAG: Bucket = Bucket { policy: "calibration-diagnostics", max: DIAG_RATE_MAX, window_ms: DIAG_RATE_WINDOW_MS };

impl Bucket {
    /// Header `RateLimit-*` (bozza IETF + alias delle bozze precedenti).
    pub fn headers(&self, s: &RateState) -> [(&'static str, String); 5] {
        [
            ("ratelimit-policy", format!("\"{}\";q={};w={}", self.policy, self.max, self.window_ms / 1000)),
            ("ratelimit", format!("\"{}\";r={};t={}", self.policy, js_num(s.remaining), js_num(s.reset_seconds))),
            ("ratelimit-limit", self.max.to_string()),
            ("ratelimit-remaining", js_num(s.remaining)),
            ("ratelimit-reset", js_num(s.reset_seconds)),
        ]
    }
}

fn ceil_s(ms: i64) -> f64 {
    (ms as f64 / 1000.0).ceil()
}

#[derive(Default)]
pub struct Limits {
    post: HashMap<String, Vec<i64>>,
    events: HashMap<String, Vec<i64>>,
    diag: HashMap<String, Vec<i64>>,
    traces: HashMap<String, Vec<TraceHit>>,
    trace_ids: u64,
}

/// Una parte ammessa: i byte sono quelli prenotati finche' il corpo non e'
/// arrivato.
struct TraceHit {
    ts: i64,
    bytes: f64,
    id: u64,
}

/// Quote per IP delle tracce (variabili d'ambiente `TRACES_IP_*`).
pub struct TraceQuota {
    pub minute_max: f64,
    pub day_max: f64,
    pub day_max_bytes: f64,
}

pub const TRACE_POLICY: &str = "calibration-traces";

/// `setTraceRateLimitHeaders` (il massimo al minuto viene dall'ambiente).
pub fn trace_headers(q: &TraceQuota, s: &RateState) -> [(&'static str, String); 5] {
    let (max, left, reset) = (js_num(q.minute_max), js_num(s.remaining), js_num(s.reset_seconds));
    [
        ("ratelimit-policy", format!("\"{TRACE_POLICY}\";q={max};w=60")),
        ("ratelimit", format!("\"{TRACE_POLICY}\";r={left};t={reset}")),
        ("ratelimit-limit", max),
        ("ratelimit-remaining", left),
        ("ratelimit-reset", reset),
    ]
}

fn cap<T>(map: &mut HashMap<String, Vec<T>>) {
    if map.len() > RATE_LIMIT_MAX_KEYS {
        map.clear();
    }
}

/// `checkPostRateLimit` / `checkEventRateLimit`.
fn check_window(map: &mut HashMap<String, Vec<i64>>, ip: &str, now: i64, b: &Bucket) -> RateState {
    cap(map);
    let mut hits: Vec<i64> = map.get(ip).map(|h| h.iter().copied().filter(|&ts| now - ts < b.window_ms).collect()).unwrap_or_default();
    let reset_seconds = match hits.first() {
        None => ceil_s(b.window_ms),
        Some(&first) => ceil_s(first + b.window_ms - now).max(1.0),
    };
    if hits.len() >= b.max {
        return RateState { allowed: false, remaining: 0.0, reset_seconds };
    }
    hits.push(now);
    let remaining = (b.max - hits.len()) as f64;
    map.insert(ip.to_string(), hits);
    RateState { allowed: true, remaining, reset_seconds }
}

impl Limits {
    pub fn check_post(&mut self, ip: &str, now: i64) -> RateState {
        check_window(&mut self.post, ip, now, &POST)
    }

    pub fn check_event(&mut self, ip: &str, now: i64) -> RateState {
        check_window(&mut self.events, ip, now, &EVENTS)
    }

    /// `checkDiagRateLimit`: 3 all'ora e `day_max` nelle 24 ore per IP.
    pub fn check_diag(&mut self, ip: &str, now: i64, day_max: f64) -> RateState {
        cap(&mut self.diag);
        let mut day: Vec<i64> = self
            .diag
            .get(ip)
            .map(|h| h.iter().copied().filter(|&ts| now - ts < DIAG_IP_DAY_WINDOW_MS).collect())
            .unwrap_or_default();
        let hour = |d: &[i64]| d.iter().copied().filter(|&ts| now - ts < DIAG_RATE_WINDOW_MS).collect::<Vec<_>>();
        let hits = hour(&day);
        let reset_seconds = match hits.first() {
            None => ceil_s(DIAG_RATE_WINDOW_MS),
            Some(&first) => ceil_s(first + DIAG_RATE_WINDOW_MS - now).max(1.0),
        };
        if day.len() as f64 >= day_max {
            // DIAG_IP_DAY_MAX <= 0 (es. "-1", che `Number(x) || 6` accetta):
            // nessun hit nella finestra, `day[0]` in JS e' undefined e il reset
            // vale NaN (Math.max(1, NaN)). Stesso esito, senza panic.
            let reset = match day.first() {
                Some(&first) => ceil_s(first + DIAG_IP_DAY_WINDOW_MS - now).max(1.0),
                None => f64::NAN,
            };
            self.diag.insert(ip.to_string(), day);
            return RateState { allowed: false, remaining: 0.0, reset_seconds: reset };
        }
        if hits.len() >= DIAG_RATE_MAX {
            self.diag.insert(ip.to_string(), day);
            return RateState { allowed: false, remaining: 0.0, reset_seconds };
        }
        day.push(now);
        let after = hour(&day).len();
        let remaining = ((DIAG_RATE_MAX - after) as f64).min(day_max - day.len() as f64);
        self.diag.insert(ip.to_string(), day);
        RateState { allowed: true, remaining, reset_seconds }
    }

    /// `checkTraceRateLimit`: prenota `reserve` byte prima di leggere, cosi'
    /// richieste contemporanee non superano la quota. L'id serve a
    /// `set_trace_bytes`.
    pub fn check_trace(&mut self, ip: &str, now: i64, q: &TraceQuota, reserve: f64) -> (RateState, u64) {
        cap(&mut self.traces);
        let wait = |first: Option<i64>, window: i64| match first {
            None => ceil_s(window),
            Some(ts) => ceil_s(ts + window - now).max(1.0),
        };
        let refused = |reset_seconds| (RateState { allowed: false, remaining: 0.0, reset_seconds }, 0);
        let fresh = |h: &&TraceHit| now - h.ts < DIAG_IP_DAY_WINDOW_MS;
        let all = self.traces.get(ip).map(Vec::as_slice).unwrap_or(&[]);
        let day_len = all.iter().filter(fresh).count() as f64;
        let used: f64 = all.iter().filter(fresh).map(|h| h.bytes).sum();
        if day_len >= q.day_max || used + reserve > q.day_max_bytes {
            return refused(wait(all.iter().find(fresh).map(|h| h.ts), DIAG_IP_DAY_WINDOW_MS));
        }
        let in_minute = |h: &&TraceHit| now - h.ts < POST_RATE_WINDOW_MS;
        let minute_len = all.iter().filter(in_minute).count() as f64;
        let reset_seconds = wait(all.iter().find(in_minute).map(|h| h.ts), POST_RATE_WINDOW_MS);
        if minute_len >= q.minute_max {
            return refused(reset_seconds);
        }
        self.trace_ids += 1;
        let id = self.trace_ids;
        let hits = self.traces.entry(ip.to_string()).or_default();
        hits.retain(|h| now - h.ts < DIAG_IP_DAY_WINDOW_MS);
        hits.push(TraceHit { ts: now, bytes: reserve, id });
        let remaining = (q.minute_max - minute_len - 1.0).min(q.day_max - day_len - 1.0);
        (RateState { allowed: true, remaining, reset_seconds }, id)
    }

    /// La lunghezza vera del corpo al posto di quella prenotata.
    pub fn set_trace_bytes(&mut self, ip: &str, id: u64, bytes: f64) {
        if let Some(h) = self.traces.get_mut(ip).and_then(|hits| hits.iter_mut().find(|h| h.id == id)) {
            h.bytes = bytes;
        }
    }

    /// `pruneRateLimits(now)`: ogni mappa tiene la finestra piu' lunga che
    /// il suo limiter legge (24 ore per la diagnostica).
    pub fn prune(&mut self, now: i64) {
        let keep = |map: &mut HashMap<String, Vec<i64>>, window: i64| {
            map.retain(|_, hits| {
                hits.retain(|&ts| now - ts < window);
                !hits.is_empty()
            });
        };
        keep(&mut self.post, POST_RATE_WINDOW_MS);
        keep(&mut self.events, EVENT_RATE_WINDOW_MS);
        keep(&mut self.diag, DIAG_IP_DAY_WINDOW_MS);
        self.traces.retain(|_, hits| {
            hits.retain(|h| now - h.ts < DIAG_IP_DAY_WINDOW_MS);
            !hits.is_empty()
        });
    }

    pub fn is_empty(&self) -> bool {
        self.post.is_empty() && self.events.is_empty() && self.diag.is_empty() && self.traces.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finestra_e_header() {
        let mut l = Limits::default();
        let t0 = 1_000_000;
        for i in 0..10 {
            let s = l.check_post("a", t0 + i * 1000);
            assert!(s.allowed);
            assert_eq!(s.remaining, (9 - i) as f64);
            assert_eq!(s.reset_seconds, if i == 0 { 60.0 } else { (60 - i) as f64 });
        }
        let s = l.check_post("a", t0 + 10_500);
        assert!(!s.allowed);
        assert_eq!(s.reset_seconds, 50.0);
        assert_eq!(POST.headers(&s)[1].1, "\"calibration-submissions\";r=0;t=50");
        assert!(l.check_post("b", t0).allowed);
        assert!(l.check_post("a", t0 + 60_000).allowed);
    }

    #[test]
    fn diagnostica_ora_e_giorno() {
        let mut l = Limits::default();
        let t0 = 10_000_000;
        assert!(l.check_diag("x", t0, 2.0).allowed);
        assert!(l.check_diag("x", t0 + 1, 2.0).allowed);
        let s = l.check_diag("x", t0 + 2, 2.0);
        assert!(!s.allowed);
        assert!(s.reset_seconds > 3600.0);
        // il prune a +2h non dimentica il tetto del giorno
        l.prune(t0 + 2 * 3_600_000);
        assert!(!l.check_diag("x", t0 + 2 * 3_600_000, 2.0).allowed);
        l.prune(t0 + 25 * 3_600_000);
        assert!(l.is_empty());
        assert!(l.check_diag("x", t0 + 25 * 3_600_000, 2.0).allowed);
        // tetto negativo: 429 con reset NaN come in JS, nessun panic
        let s = l.check_diag("z", t0, -1.0);
        assert!(!s.allowed);
        assert_eq!(DIAG.headers(&s)[1].1, "\"calibration-diagnostics\";r=0;t=NaN");
        let s = l.check_diag("y", t0, f64::INFINITY);
        assert_eq!(DIAG.headers(&s)[3].1, "2");
    }
}
