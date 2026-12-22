//! Contratto v1 (`POST /api/calib/v1/sessions`): `validateBody`,
//! `isRfc3339DateTime` e il record JSONL di server.js, con gli stessi testi
//! d'errore e lo stesso ordine dei controlli.

use crate::js::{JStr, V, eq_str, jstr};

const ALLOWED_TOP_LEVEL_KEYS: &[&str] = &["t", "board", "fw", "before", "after", "passes", "unstableEvents", "gate", "gateOff"];

fn is_finite_in_range(v: Option<&V>, min: f64, max: f64) -> bool {
    matches!(v, Some(V::Num(n)) if n.is_finite() && *n >= min && *n <= max)
}

fn is_integer(v: &V) -> bool {
    matches!(v, V::Num(n) if n.is_finite() && n.fract() == 0.0)
}

/// `isRfc3339DateTime`: regex
/// `^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$`
/// (senza flag `u`: `\d` e' solo ASCII) piu' i controlli di calendario.
pub fn is_rfc3339(v: Option<&V>) -> bool {
    let Some(V::Str(s)) = v else { return false };
    let b: Vec<u8> = match s.iter().map(|&u| u8::try_from(u).ok().filter(u8::is_ascii)).collect::<Option<Vec<u8>>>() {
        Some(b) => b,
        None => return false, // un carattere non ASCII non puo' combaciare
    };
    let mut i = 0;
    let num = |b: &[u8], i: &mut usize, n: usize| -> Option<u32> {
        let part = b.get(*i..*i + n)?;
        if !part.iter().all(u8::is_ascii_digit) {
            return None;
        }
        *i += n;
        part.iter().try_fold(0u32, |acc, d| Some(acc * 10 + u32::from(d - b'0')))
    };
    let lit = |b: &[u8], i: &mut usize, cs: &[u8]| -> bool {
        match b.get(*i) {
            Some(c) if cs.contains(c) => {
                *i += 1;
                true
            }
            _ => false,
        }
    };
    let parsed = (|| {
        let year = num(&b, &mut i, 4)?;
        lit(&b, &mut i, b"-").then_some(())?;
        let month = num(&b, &mut i, 2)?;
        lit(&b, &mut i, b"-").then_some(())?;
        let day = num(&b, &mut i, 2)?;
        lit(&b, &mut i, b"Tt").then_some(())?;
        let hour = num(&b, &mut i, 2)?;
        lit(&b, &mut i, b":").then_some(())?;
        let minute = num(&b, &mut i, 2)?;
        lit(&b, &mut i, b":").then_some(())?;
        let second = num(&b, &mut i, 2)?;
        if lit(&b, &mut i, b".") {
            let st = i;
            while b.get(i).is_some_and(u8::is_ascii_digit) {
                i += 1;
            }
            if i == st {
                return None;
            }
        }
        let (oh, om) = if lit(&b, &mut i, b"Zz") {
            (0, 0)
        } else if lit(&b, &mut i, b"+-") {
            let oh = num(&b, &mut i, 2)?;
            lit(&b, &mut i, b":").then_some(())?;
            (oh, num(&b, &mut i, 2)?)
        } else {
            return None;
        };
        (i == b.len()).then_some((year, month, day, hour, minute, second, oh, om))
    })();
    let Some((year, month, day, hour, minute, second, oh, om)) = parsed else { return false };
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let dim = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    (1..=12).contains(&month)
        && day >= 1
        && day <= dim[(month - 1) as usize]
        && hour <= 23
        && minute <= 59
        && second <= 59
        && oh <= 23
        && om <= 59
}

fn is_off_noise(v: Option<&V>) -> bool {
    match v {
        Some(V::Arr(a)) if a.len() == 2 => is_finite_in_range(a.first(), 0.0, 200.0) && is_finite_in_range(a.get(1), 0.0, 200.0),
        _ => false,
    }
}

/// `isCalibSlot`: null (o assente) oppure esattamente `{ off, noise }`.
fn is_calib_slot(v: Option<&V>) -> bool {
    match v {
        None | Some(V::Null) => true,
        Some(V::Obj(fields)) => {
            fields.len() == 2
                && fields.iter().any(|(k, _)| eq_str(k, "off"))
                && fields.iter().any(|(k, _)| eq_str(k, "noise"))
                && is_off_noise(v.and_then(|o| o.get("off")))
                && is_off_noise(v.and_then(|o| o.get("noise")))
        }
        _ => false,
    }
}

/// `validateBody`: None se valido, altrimenti il messaggio (`detail`).
/// `body` = None quando `req.body` e' undefined.
pub fn validate(body: Option<&V>) -> Option<JStr> {
    let err = |s: &str| Some(jstr(s));
    let Some(obj @ V::Obj(fields)) = body else {
        return err("Body must be a JSON object");
    };
    for (k, _) in fields {
        if !ALLOWED_TOP_LEVEL_KEYS.iter().any(|a| eq_str(k, a)) {
            let mut m = jstr("Unknown field: ");
            m.extend_from_slice(k);
            return Some(m);
        }
    }
    let has = |k: &str| obj.get(k).is_some();
    if !is_rfc3339(obj.get("t")) {
        return err("Field \"t\" must be an RFC 3339 date-time string");
    }
    match obj.get("board") {
        None if !has("board") => return err("Field \"board\" is required"),
        None | Some(V::Null) => {}
        Some(V::Str(s)) if s.len() <= 20 => {}
        Some(_) => return err("Field \"board\" must be a string ≤ 20 chars or null"),
    }
    match obj.get("fw") {
        None | Some(V::Null) => {}
        Some(v) if is_integer(v) => {}
        Some(_) => return err("Field \"fw\" must be an integer or null"),
    }
    if !has("fw") {
        return err("Field \"fw\" is required");
    }
    if !has("before") {
        return err("Field \"before\" is required");
    }
    if !is_calib_slot(obj.get("before")) {
        return err("Field \"before\" must be null or { off: [num,num], noise: [num,num] } with values 0–200");
    }
    if !has("after") {
        return err("Field \"after\" is required");
    }
    if !is_calib_slot(obj.get("after")) {
        return err("Field \"after\" must be null or { off: [num,num], noise: [num,num] } with values 0–200");
    }
    if !has("passes") {
        return err("Field \"passes\" is required");
    }
    match obj.get("passes") {
        Some(V::Arr(a)) if a.len() <= 8 => {
            if a.iter().any(|p| !matches!(p, V::Num(n) if n.is_finite())) {
                return err("Field \"passes\" must contain only finite numbers");
            }
        }
        _ => return err("Field \"passes\" must be an array of ≤ 8 numbers"),
    }
    if !has("unstableEvents") {
        return err("Field \"unstableEvents\" is required");
    }
    match obj.get("unstableEvents") {
        Some(v @ V::Num(n)) if is_integer(v) && *n >= 0.0 && *n <= 100.0 => {}
        _ => return err("Field \"unstableEvents\" must be an integer 0–100"),
    }
    if !has("gate") {
        return err("Field \"gate\" is required");
    }
    if !is_finite_in_range(obj.get("gate"), 0.0, 1.0) {
        return err("Field \"gate\" must be a finite number 0–1");
    }
    if !has("gateOff") {
        return err("Field \"gateOff\" is required");
    }
    if !matches!(obj.get("gateOff"), Some(V::Bool(_))) {
        return err("Field \"gateOff\" must be a boolean");
    }
    None
}

/// Il record JSONL: solo i campi validati, nell'ordine di server.js, piu'
/// `receivedAt`. Mai IP, user-agent o metadati della richiesta.
pub fn record(body: &V, received_at: &str) -> String {
    use crate::js::{write_json, write_str};
    let mut out = String::with_capacity(256);
    out.push('{');
    let mut first = true;
    let mut field = |out: &mut String, k: &str, v: Option<&V>| {
        if !first {
            out.push(',');
        }
        first = false;
        write_str(k, out);
        out.push(':');
        match v {
            Some(v) => write_json(v, out),
            None => out.push_str("null"),
        }
    };
    // `?? null` per board/fw/before/after; gli altri campi ci sono di sicuro.
    for k in ["t", "board", "fw", "before", "after", "passes", "unstableEvents", "gate", "gateOff"] {
        field(&mut out, k, body.get(k));
    }
    out.push_str(",\"receivedAt\":");
    write_str(received_at, &mut out);
    out.push('}');
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::js::parse_str;

    fn msg(s: &str) -> Option<String> {
        let v = parse_str(s).unwrap();
        validate(Some(&v)).map(|e| String::from_utf16(&e).unwrap())
    }

    const OK: &str = r#"{"t":"2026-07-20T10:00:00.000Z","board":"v1.2","fw":3,"before":{"off":[10,20],"noise":[5,8]},"after":{"off":[1,2],"noise":[1,1]},"passes":[1.1,2.2,3.3],"unstableEvents":2,"gate":0.5,"gateOff":false}"#;

    #[test]
    fn date_rfc3339() {
        let t = |s: &str| is_rfc3339(Some(&V::Str(jstr(s))));
        assert!(t("2026-09-09T12:00:00+02:00"));
        assert!(t("2026-09-09t12:00:00.123456789z"));
        assert!(t("2024-02-29T00:00:00Z"));
        assert!(!t("2026-02-29T00:00:00Z"));
        assert!(!t("2026-02-30T10:00:00Z"));
        assert!(!t("2026-09-09T10:00:60Z"));
        assert!(!t("2026-09-09T24:00:00Z"));
        assert!(!t("2026-13-09T10:00:00Z"));
        assert!(!t("2026-09-09T10:00:00"));
        assert!(!t("2026-09-09"));
        assert!(!t("2026-09-09T10:00:00.Z"));
        assert!(t("2026-09-09T10:00:00+23:59"));
        assert!(!t("2026-09-09T10:00:00+24:00"));
        assert!(!t("٢٠٢٦-09-09T10:00:00Z"));
        assert!(!is_rfc3339(None));
    }

    #[test]
    fn validazione_come_server_js() {
        assert_eq!(msg(OK), None);
        assert_eq!(msg("[1,2]").as_deref(), Some("Body must be a JSON object"));
        assert_eq!(msg(&OK.replace("\"gateOff\":false", "\"gateOff\":false,\"zzz\":1,\"10\":2")).as_deref(), Some("Unknown field: 10"));
        assert_eq!(msg(&OK.replace("\"board\":\"v1.2\",", "")).as_deref(), Some("Field \"board\" is required"));
        assert_eq!(msg(&OK.replace("\"v1.2\"", "\"xxxxxxxxxxxxxxxxxxx😀\"")).as_deref(), Some("Field \"board\" must be a string ≤ 20 chars or null"));
        assert_eq!(msg(&OK.replace("\"v1.2\"", "\"xxxxxxxxxxxxxxxxxx😀\"")), None);
        assert_eq!(msg(&OK.replace("\"fw\":3", "\"fw\":3.5")).as_deref(), Some("Field \"fw\" must be an integer or null"));
        assert_eq!(msg(&OK.replace("\"fw\":3", "\"fw\":2e0")), None);
        assert_eq!(msg(&OK.replace("[10,20]", "[201,1]")).as_deref(), Some("Field \"before\" must be null or { off: [num,num], noise: [num,num] } with values 0–200"));
        assert_eq!(msg(&OK.replace("\"gate\":0.5", "\"gate\":1e400")).as_deref(), Some("Field \"gate\" must be a finite number 0–1"));
    }

    #[test]
    fn record_conserva_l_ordine_dell_utente() {
        let v = parse_str(&OK.replace("{\"off\":[1,2],\"noise\":[1,1]}", "{\"noise\":[1,1],\"off\":[1,2.0]}")).unwrap();
        assert_eq!(
            record(&v, "2026-10-19T00:00:00.000Z"),
            r#"{"t":"2026-07-20T10:00:00.000Z","board":"v1.2","fw":3,"before":{"off":[10,20],"noise":[5,8]},"after":{"noise":[1,1],"off":[1,2]},"passes":[1.1,2.2,3.3],"unstableEvents":2,"gate":0.5,"gateOff":false,"receivedAt":"2026-10-19T00:00:00.000Z"}"#
        );
    }
}
