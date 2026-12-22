//! Rate limit in memoria per IP, come in server.js: tre bucket separati
//! (v1 10/min, eventi v2 30/min, report diagnostici 3/ora e
//! `DIAG_IP_DAY_MAX`/giorno), applicati prima del parse del body. Una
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
}

fn cap(map: &mut HashMap<String, Vec<i64>>) {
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
    }

    pub fn is_empty(&self) -> bool {
        self.post.is_empty() && self.events.is_empty() && self.diag.is_empty()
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
