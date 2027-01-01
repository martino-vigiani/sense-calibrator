//! Validatore del sottoinsieme di JSON Schema 2020-12 usato dai contratti
//! (porting di `check` in events-v2.js, che a sua volta e' quello della
//! pagina). Si interpreta lo schema vero, quello incorporato da
//! `../calib-telemetry/contract/` (gli stessi file byte per byte che il JS e
//! il sito fissano con lo SHA-256), non regole ricopiate a mano: se il
//! contratto cambia, il binario segue al prossimo build.
//!
//! Lo schema si compila all'avvio: ogni nodo raggiungibile dalla radice deve
//! usare solo parole chiave gestite, ogni `$ref` deve risolversi, ogni
//! `pattern` deve essere nel sottoinsieme di regex supportato. Il JS lo
//! scopre alla prima richiesta che visita quel nodo (e lancia: 500); qui il
//! servizio non parte proprio. Stesso effetto sul contratto vero: nessun
//! controllo manca mai in silenzio.
//!
//! L'ordine dei controlli e i testi degli errori sono quelli del JS: il
//! `detail` del 400 e' il primo errore, identico.

use std::collections::HashMap;

use crate::js::{JStr, Kind, V, jstr, strict_eq, to_number, truthy, write_json};
use crate::util::js_num;

pub const EVENTS_SCHEMA: &str = include_str!("../../calib-telemetry/contract/events-v2.schema.json");
pub const DIAGNOSTICS_SCHEMA: &str = include_str!("../../calib-telemetry/contract/diagnostics-v1.schema.json");
pub const TRACES_SCHEMA: &str = include_str!("../../calib-telemetry/contract/traces-v1.schema.json");

const ANNOTATIONS: &[&str] = &["$schema", "$id", "title", "description", "discriminator", "$defs"];
const KEYWORDS: &[&str] = &[
    "$ref", "type", "const", "enum", "minimum", "maximum", "pattern", "minItems", "maxItems", "items",
    "uniqueItems", "required", "properties", "additionalProperties", "oneOf",
];

#[derive(Clone, Copy)]
enum Ty {
    Null,
    Array,
    Integer,
    Number,
    Boolean,
    String,
    Object,
}

impl Ty {
    fn parse(s: &str) -> Option<Ty> {
        Some(match s {
            "null" => Ty::Null,
            "array" => Ty::Array,
            "integer" => Ty::Integer,
            "number" => Ty::Number,
            "boolean" => Ty::Boolean,
            "string" => Ty::String,
            "object" => Ty::Object,
            _ => return None,
        })
    }

    fn matches(self, k: Kind) -> bool {
        matches!(
            (self, k),
            (Ty::Null, Kind::Null)
                | (Ty::Array, Kind::Array)
                | (Ty::Integer, Kind::Integer)
                | (Ty::Number, Kind::Number | Kind::Integer)
                | (Ty::Boolean, Kind::Boolean)
                | (Ty::String, Kind::String)
                | (Ty::Object, Kind::Object)
        )
    }
}

enum OneOf {
    /// `discriminator.propertyName` + `mapping` (tag → nodo del $def).
    Disc { prop: String, mapping: Vec<(JStr, usize)> },
    Branches(Vec<usize>),
}

#[derive(Default)]
struct Node {
    ref_: Option<usize>,
    one_of: Option<OneOf>,
    /// (tipi, testo per il messaggio "must be a or b").
    types: Option<(Vec<Ty>, String)>,
    /// `const` (JSON per il messaggio).
    konst: Option<(V, String)>,
    enum_: Option<Vec<V>>,
    minimum: Option<f64>,
    maximum: Option<f64>,
    pattern: Option<Pattern>,
    min_items: Option<f64>,
    max_items: Option<f64>,
    unique: bool,
    items: Option<usize>,
    required: Vec<JStr>,
    props: Vec<(JStr, usize)>,
    additional_false: bool,
}

pub struct Schema {
    nodes: Vec<Node>,
    root: usize,
}

struct Compiler<'a> {
    root: &'a V,
    nodes: Vec<Node>,
    defs: HashMap<String, usize>,
}

fn s_of(v: &V) -> Option<String> {
    match v {
        V::Str(s) => String::from_utf16(s).ok(),
        _ => None,
    }
}

impl Compiler<'_> {
    fn def(&mut self, r: &str) -> Result<usize, String> {
        let name = r
            .strip_prefix("#/$defs/")
            .filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_alphanumeric()))
            .ok_or_else(|| format!("Unsupported $ref {r}"))?;
        if let Some(&id) = self.defs.get(name) {
            return Ok(id);
        }
        let target = self.root.get("$defs").and_then(|d| d.get(name)).ok_or_else(|| format!("Unsupported $ref {r}"))?;
        // Segnaposto prima di compilare: i riferimenti ricorsivi trovano l'id.
        let id = self.nodes.len();
        self.nodes.push(Node::default());
        self.defs.insert(name.to_string(), id);
        let node = self.build(target, &format!("$defs/{name}"))?;
        self.nodes[id] = node;
        Ok(id)
    }

    fn compile(&mut self, v: &V, at: &str) -> Result<usize, String> {
        let node = self.build(v, at)?;
        self.nodes.push(node);
        Ok(self.nodes.len() - 1)
    }

    fn build(&mut self, v: &V, at: &str) -> Result<Node, String> {
        let V::Obj(fields) = v else { return Err(format!("schema non oggetto in {at}")) };
        let mut n = Node::default();
        for (k, val) in fields {
            let key = String::from_utf16_lossy(k);
            if !KEYWORDS.contains(&key.as_str()) && !ANNOTATIONS.contains(&key.as_str()) {
                return Err(format!("Unsupported schema keyword {key} at {at}"));
            }
            let bad = || format!("valore non gestito per {key} in {at}");
            match key.as_str() {
                "$ref" => {
                    if truthy(Some(val)) {
                        let r = s_of(val).ok_or_else(bad)?;
                        n.ref_ = Some(self.def(&r)?);
                    }
                }
                "type" => {
                    let names: Vec<String> = match val {
                        V::Arr(a) => a.iter().map(s_of).collect::<Option<_>>().ok_or_else(bad)?,
                        other => vec![s_of(other).ok_or_else(bad)?],
                    };
                    let tys = names.iter().map(|t| Ty::parse(t)).collect::<Option<Vec<_>>>().ok_or_else(bad)?;
                    n.types = Some((tys, names.join(" or ")));
                }
                "const" => {
                    if matches!(val, V::Arr(_) | V::Obj(_)) {
                        return Err(bad());
                    }
                    let mut txt = String::new();
                    write_json(val, &mut txt);
                    n.konst = Some((clone_prim(val).ok_or_else(bad)?, txt));
                }
                "enum" => {
                    if truthy(Some(val)) {
                        let a = val.as_arr().ok_or_else(bad)?;
                        n.enum_ = Some(a.iter().map(clone_prim).collect::<Option<_>>().ok_or_else(bad)?);
                    }
                }
                "minimum" => n.minimum = Some(val.as_num().ok_or_else(bad)?),
                "maximum" => n.maximum = Some(val.as_num().ok_or_else(bad)?),
                "minItems" => n.min_items = Some(val.as_num().ok_or_else(bad)?),
                "maxItems" => n.max_items = Some(val.as_num().ok_or_else(bad)?),
                "pattern" => n.pattern = Some(Pattern::compile(&s_of(val).ok_or_else(bad)?).ok_or_else(bad)?),
                "uniqueItems" => n.unique = truthy(Some(val)),
                "items" => {
                    if truthy(Some(val)) {
                        n.items = Some(self.compile(val, &format!("{at}/items"))?);
                    }
                }
                "required" => {
                    if truthy(Some(val)) {
                        let a = val.as_arr().ok_or_else(bad)?;
                        for r in a {
                            match r {
                                V::Str(s) => n.required.push(s.clone()),
                                _ => return Err(bad()),
                            }
                        }
                    }
                }
                "properties" => {
                    if truthy(Some(val)) {
                        let V::Obj(props) = val else { return Err(bad()) };
                        for (pk, pv) in props {
                            let id = self.compile(pv, &format!("{at}/properties/{}", String::from_utf16_lossy(pk)))?;
                            n.props.push((pk.clone(), id));
                        }
                    }
                }
                "additionalProperties" => n.additional_false = matches!(val, V::Bool(false)),
                "oneOf"
                    if truthy(Some(val)) => {
                        let disc = v.get("discriminator").filter(|d| truthy(d.get("propertyName")));
                        n.one_of = Some(match disc {
                            Some(d) => {
                                let prop = d.get("propertyName").and_then(s_of).ok_or_else(bad)?;
                                let mut mapping = Vec::new();
                                if let Some(V::Obj(m)) = d.get("mapping") {
                                    for (tag, r) in m {
                                        let r = s_of(r).ok_or_else(bad)?;
                                        mapping.push((tag.clone(), self.def(&r)?));
                                    }
                                }
                                OneOf::Disc { prop, mapping }
                            }
                            None => {
                                let a = val.as_arr().ok_or_else(bad)?;
                                let mut ids = Vec::new();
                                for (i, b) in a.iter().enumerate() {
                                    ids.push(self.compile(b, &format!("{at}/oneOf/{i}"))?);
                                }
                                OneOf::Branches(ids)
                            }
                        });
                    }
                _ => {} // annotazioni
            }
        }
        Ok(n)
    }
}

fn clone_prim(v: &V) -> Option<V> {
    Some(match v {
        V::Null => V::Null,
        V::Bool(b) => V::Bool(*b),
        V::Num(n) => V::Num(*n),
        V::Str(s) => V::Str(s.clone()),
        _ => return None,
    })
}

/// Percorso dell'errore costruito a pezzi (`$`, `.chiave`, `[i]`).
struct PathBuf16(Vec<u16>);

impl PathBuf16 {
    fn push_str(&mut self, s: &str) {
        self.0.extend(s.encode_utf16());
    }
}

impl Schema {
    pub fn compile(text: &str) -> Result<Schema, String> {
        let root = crate::js::parse_str(text).map_err(|_| "schema JSON non valido".to_string())?;
        let mut c = Compiler { root: &root, nodes: Vec::new(), defs: HashMap::new() };
        let r = c.compile(&root, "$")?;
        Ok(Schema { nodes: c.nodes, root: r })
    }

    /// `validateSchema`: None se valido, altrimenti il primo errore.
    pub fn validate(&self, value: &V) -> Option<JStr> {
        let mut path = PathBuf16(jstr("$"));
        let mut err = None;
        if self.check(self.root, value, &mut path, &mut err) { None } else { Some(err.unwrap_or_else(|| jstr("$: invalid"))) }
    }

    fn check(&self, id: usize, value: &V, path: &mut PathBuf16, err: &mut Option<JStr>) -> bool {
        let node = &self.nodes[id];
        let fail = |path: &PathBuf16, err: &mut Option<JStr>, msg: &[u16]| {
            if err.is_none() {
                let mut e = path.0.clone();
                e.extend(": ".encode_utf16());
                e.extend_from_slice(msg);
                *err = Some(e);
            }
            false
        };
        if let Some(r) = node.ref_
            && !self.check(r, value, path, err)
        {
            return false;
        }
        if let Some(one) = &node.one_of {
            match one {
                OneOf::Disc { prop, mapping } => {
                    let tag = match value {
                        V::Obj(_) => value.get(prop),
                        _ => None,
                    };
                    let target = match tag {
                        Some(V::Str(t)) => mapping.iter().find(|(k, _)| k == t).map(|(_, id)| *id),
                        _ => None,
                    };
                    let Some(target) = target else {
                        return fail(path, err, &jstr(&format!("unknown {prop}")));
                    };
                    if !self.check(target, value, path, err) {
                        return false;
                    }
                }
                OneOf::Branches(branches) => {
                    let matched = branches.iter().filter(|&&b| self.check(b, value, path, &mut Some(Vec::new()))).count();
                    if matched != 1 {
                        return fail(path, err, &jstr(&format!("must match exactly one schema (matched {matched})")));
                    }
                }
            }
        }
        if let Some((tys, names)) = &node.types
            && !tys.iter().any(|t| t.matches(value.kind()))
        {
            return fail(path, err, &jstr(&format!("must be {names}")));
        }
        if let Some((k, txt)) = &node.konst
            && !strict_eq(Some(value), Some(k))
        {
            return fail(path, err, &jstr(&format!("must be {txt}")));
        }
        if let Some(options) = &node.enum_
            && !options.iter().any(|o| strict_eq(Some(o), Some(value)))
        {
            return fail(path, err, &jstr("is not an allowed value"));
        }
        let kind = value.kind();
        if let (Kind::Integer | Kind::Number, V::Num(x)) = (kind, value) {
            if let Some(m) = node.minimum
                && *x < m
            {
                return fail(path, err, &jstr(&format!("must be ≥ {}", js_num(m))));
            }
            if let Some(m) = node.maximum
                && *x > m
            {
                return fail(path, err, &jstr(&format!("must be ≤ {}", js_num(m))));
            }
        }
        if let (V::Str(s), Some(p)) = (value, &node.pattern)
            && !p.test(s)
        {
            return fail(path, err, &jstr("does not match the pattern"));
        }
        if let V::Arr(items) = value {
            let len = items.len() as f64;
            if let Some(m) = node.min_items
                && len < m
            {
                return fail(path, err, &jstr(&format!("needs at least {} items", js_num(m))));
            }
            if let Some(m) = node.max_items
                && len > m
            {
                return fail(path, err, &jstr(&format!("allows at most {} items", js_num(m))));
            }
            if node.unique {
                // new Set(value.map(JSON.stringify)).size !== value.length
                let mut seen = std::collections::HashSet::with_capacity(items.len());
                for it in items {
                    let mut s = String::new();
                    write_json(it, &mut s);
                    seen.insert(s);
                }
                if seen.len() != items.len() {
                    return fail(path, err, &jstr("has duplicate items"));
                }
            }
            if let Some(it) = node.items {
                for (i, x) in items.iter().enumerate() {
                    let len = path.0.len();
                    path.push_str(&format!("[{i}]"));
                    let ok = self.check(it, x, path, err);
                    path.0.truncate(len);
                    if !ok {
                        return false;
                    }
                }
            }
        }
        if let V::Obj(fields) = value {
            for r in &node.required {
                if !fields.iter().any(|(k, _)| k == r) {
                    let mut m = jstr("missing field ");
                    m.extend_from_slice(r);
                    return fail(path, err, &m);
                }
            }
            for (k, v) in fields {
                if let Some((_, pid)) = node.props.iter().find(|(pk, _)| pk == k) {
                    let len = path.0.len();
                    path.0.push(u16::from(b'.'));
                    path.0.extend_from_slice(k);
                    let ok = self.check(*pid, v, path, err);
                    path.0.truncate(len);
                    if !ok {
                        return false;
                    }
                } else if node.additional_false {
                    let mut m = jstr("unknown field ");
                    m.extend_from_slice(k);
                    return fail(path, err, &m);
                }
            }
        }
        true
    }
}

// ============================================================================
// CONTRATTI
// ============================================================================

pub struct Contracts {
    pub events: Schema,
    pub diagnostics: Schema,
    pub traces: Schema,
}

impl Contracts {
    pub fn load() -> Result<Contracts, String> {
        Ok(Contracts {
            events: Schema::compile(EVENTS_SCHEMA)?,
            diagnostics: Schema::compile(DIAGNOSTICS_SCHEMA)?,
            traces: Schema::compile(TRACES_SCHEMA)?,
        })
    }

    /// `validateEventV2(event)` di events-v2.js.
    pub fn validate_event_v2(&self, event: &V) -> Option<JStr> {
        if let Some(e) = self.events.validate(event) {
            return Some(e);
        }
        if event.get("type").is_some_and(|t| t.is_str("quick")) {
            // Lo schema garantisce passes e passAxes array: la lunghezza va
            // confrontata qui (il sottoinsieme non confronta campi fra loro).
            let passes = event.get("passes").and_then(V::as_arr).unwrap_or(&[]);
            let axes = event.get("passAxes").and_then(V::as_arr).unwrap_or(&[]);
            if axes.len() != passes.len() {
                return Some(jstr("$.passAxes: must match passes length"));
            }
            if passes.iter().enumerate().any(|(i, p)| matches!(p, V::Null) && !matches!(axes.get(i), Some(V::Null))) {
                return Some(jstr("$.passAxes: unverified pass must be null"));
            }
            let attempts = event.get("verification").and_then(|v| v.get("attempts"));
            let attempts: &[V] = match attempts {
                Some(V::Arr(a)) => a,
                _ => &[],
            };
            let mut previous: Option<&V> = None;
            for a in attempts {
                let pass = a.get("pass");
                let attempt = a.get("attempt");
                let bad_order = match previous {
                    Some(p) if strict_eq(pass, p.get("pass")) => {
                        // a.attempt !== previous.attempt + 1
                        let next = p.get("attempt").and_then(V::as_num).map(|n| n + 1.0);
                        !matches!((attempt, next), (Some(V::Num(x)), Some(y)) if *x == y)
                    }
                    _ => {
                        let not_first = !matches!(attempt, Some(V::Num(x)) if *x == 1.0);
                        let goes_back = previous.is_some_and(|p| match (to_number(pass), to_number(p.get("pass"))) {
                            (Some(x), Some(y)) => x <= y,
                            _ => false,
                        });
                        not_first || goes_back
                    }
                };
                if bad_order {
                    return Some(jstr("$.verification.attempts: must follow pass and attempt order"));
                }
                let measured = truthy(a.get("off")) && truthy(a.get("noise"));
                let criterion_none = a.get("criterion").is_some_and(|c| c.is_str("none"));
                if truthy(a.get("accepted")) && (!measured || criterion_none) {
                    return Some(jstr("$.verification.attempts: accepted needs a measured stability criterion"));
                }
                if !measured && !criterion_none {
                    return Some(jstr("$.verification.attempts: missing measurement has no stability criterion"));
                }
                let first = matches!(attempt, Some(V::Num(x)) if *x == 1.0);
                let not_required = a.get("hold").is_some_and(|h| h.is_str("not-required"));
                if first != not_required {
                    return Some(jstr("$.verification.attempts: hold must describe the retry only"));
                }
                previous = Some(a);
            }
        }
        None
    }

    /// `validateDiagnostics(report)` di diagnostics.js.
    pub fn validate_diagnostics(&self, report: &V) -> Option<JStr> {
        if let Some(e) = self.diagnostics.validate(report) {
            return Some(e);
        }
        let events = report.get("events").and_then(V::as_arr).unwrap_or(&[]);
        for (i, e) in events.iter().enumerate() {
            if !e.get("type").is_some_and(|t| t.is_str("calib")) {
                continue;
            }
            let inner = match e.get("event") {
                Some(ev) => self.validate_event_v2(ev),
                // Lo schema del report richiede `event`: non capita.
                None => Some(jstr("$: invalid")),
            };
            if let Some(inner) = inner {
                let mut m = jstr(&format!("$.events[{i}].event"));
                m.extend_from_slice(&inner[1.min(inner.len())..]);
                return Some(m);
            }
        }
        None
    }
}

// ============================================================================
// PATTERN (sottoinsieme di RegExp con flag 'u')
// ============================================================================

/// Regex minima: `^`, `$`, letterali, classi `[a-z0-9]` (anche negate) e
/// quantificatori `{n}`, `{n,m}`, `{n,}`, `?`, `*`, `+`. Tutto il resto fa
/// fallire la compilazione dello schema (quindi l'avvio): nessuna regex
/// viene mai valutata in modo diverso da V8 in silenzio. Si confronta per
/// code point, come con il flag `u`.
pub struct Pattern {
    start: bool,
    end: bool,
    atoms: Vec<(Atom, usize, usize)>,
}

enum Atom {
    Lit(u32),
    Class(bool, Vec<(u32, u32)>),
}

impl Atom {
    fn matches(&self, c: u32) -> bool {
        match self {
            Atom::Lit(x) => *x == c,
            Atom::Class(neg, ranges) => ranges.iter().any(|&(a, b)| a <= c && c <= b) != *neg,
        }
    }
}

impl Pattern {
    pub fn compile(p: &str) -> Option<Pattern> {
        let chars: Vec<char> = p.chars().collect();
        let mut i = 0;
        let start = chars.first() == Some(&'^');
        if start {
            i = 1;
        }
        let mut end = false;
        let mut atoms = Vec::new();
        while i < chars.len() {
            let c = chars[i];
            let atom = match c {
                '$' if i == chars.len() - 1 => {
                    end = true;
                    i += 1;
                    continue;
                }
                '[' => {
                    i += 1;
                    let neg = chars.get(i) == Some(&'^');
                    if neg {
                        i += 1;
                    }
                    let mut ranges = Vec::new();
                    loop {
                        let a = *chars.get(i)?;
                        if a == ']' {
                            i += 1;
                            break;
                        }
                        if !(a.is_ascii_alphanumeric() || a == '_' || a == ' ') {
                            return None;
                        }
                        if chars.get(i + 1) == Some(&'-') && chars.get(i + 2).is_some_and(|&b| b != ']') {
                            let b = chars[i + 2];
                            if !b.is_ascii_alphanumeric() || b < a {
                                return None;
                            }
                            ranges.push((a as u32, b as u32));
                            i += 3;
                        } else {
                            ranges.push((a as u32, a as u32));
                            i += 1;
                        }
                    }
                    Atom::Class(neg, ranges)
                }
                c if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == ' ' || c == ':' => {
                    i += 1;
                    Atom::Lit(c as u32)
                }
                _ => return None,
            };
            let (min, max) = match chars.get(i) {
                Some('?') => {
                    i += 1;
                    (0, 1)
                }
                Some('*') => {
                    i += 1;
                    (0, usize::MAX)
                }
                Some('+') => {
                    i += 1;
                    (1, usize::MAX)
                }
                Some('{') => {
                    let close = chars[i..].iter().position(|&c| c == '}')? + i;
                    let inner: String = chars[i + 1..close].iter().collect();
                    i = close + 1;
                    match inner.split_once(',') {
                        None => {
                            let n = inner.parse().ok()?;
                            (n, n)
                        }
                        Some((a, "")) => (a.parse().ok()?, usize::MAX),
                        Some((a, b)) => {
                            let (a, b) = (a.parse().ok()?, b.parse().ok()?);
                            if b < a {
                                return None;
                            }
                            (a, b)
                        }
                    }
                }
                _ => (1, 1),
            };
            if matches!(chars.get(i), Some('?' | '*' | '+' | '{')) {
                return None; // quantificatori lazy o doppi: non gestiti
            }
            atoms.push((atom, min, max));
        }
        Some(Pattern { start, end, atoms })
    }

    pub fn test(&self, s: &[u16]) -> bool {
        // Code point (con 'u' una coppia surrogata e' un carattere solo).
        let cps: Vec<u32> = char::decode_utf16(s.iter().copied())
            .map(|r| r.map(|c| c as u32).unwrap_or_else(|e| u32::from(e.unpaired_surrogate())))
            .collect();
        let starts: Vec<usize> = if self.start { vec![0] } else { (0..=cps.len()).collect() };
        starts.into_iter().any(|st| self.match_at(&cps, st, 0))
    }

    fn match_at(&self, cps: &[u32], pos: usize, ai: usize) -> bool {
        let Some((atom, min, max)) = self.atoms.get(ai) else {
            return !self.end || pos == cps.len();
        };
        // Avido con backtracking.
        let mut n = 0;
        while n < *max && pos + n < cps.len() && atom.matches(cps[pos + n]) {
            n += 1;
        }
        loop {
            if n >= *min && self.match_at(cps, pos + n, ai + 1) {
                return true;
            }
            if n == 0 || n <= *min {
                return false;
            }
            n -= 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::js::parse_str;

    #[test]
    fn pattern_del_contratto() {
        let p = Pattern::compile("^[0-9a-f]{8}$").unwrap();
        assert!(p.test(&jstr("3f9a01bc")));
        assert!(!p.test(&jstr("3F9A01BC")));
        assert!(!p.test(&jstr("3f9a01bc\n")));
        assert!(!p.test(&jstr("3f9a01b")));
        assert!(!p.test(&jstr("3f9a01bcd")));
        assert!(!p.test(&[0xD800, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37]));
        let q = Pattern::compile("a+b").unwrap();
        assert!(q.test(&jstr("xxaab")));
        assert!(Pattern::compile("(a|b)").is_none());
        assert!(Pattern::compile("^\\d+$").is_none());
    }

    #[test]
    fn parola_chiave_ignota_rifiutata() {
        let s = r##"{"$defs":{"Sid":{"type":"string","format":"uuid"}},"type":"object","properties":{"sid":{"$ref":"#/$defs/Sid"}}}"##;
        let e = Schema::compile(s).err().unwrap();
        assert!(e.contains("Unsupported schema keyword format"), "{e}");
        assert!(Schema::compile(r##"{"$ref":"#/$defs/Nope"}"##).err().unwrap().contains("Unsupported $ref"));
    }

    #[test]
    fn contratti_si_compilano() {
        let c = Contracts::load().unwrap();
        let v = parse_str("[]").unwrap();
        assert_eq!(String::from_utf16(&c.events.validate(&v).unwrap()).unwrap(), "$: unknown type");
    }
}
