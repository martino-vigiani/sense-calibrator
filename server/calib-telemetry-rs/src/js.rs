//! Valori JSON con la semantica di JavaScript, perche' le righe JSONL e i
//! report devono uscire byte per byte come da `JSON.stringify(JSON.parse(x))`
//! di Node:
//!
//! - stringhe come unita' UTF-16 (`JStr`): un surrogato spaiato (`"\ud800"`)
//!   resta tale e viene riscritto come `\ud800`, `length` conta le unita';
//! - numeri come double, scritti come `Number.prototype.toString`;
//! - oggetti con l'ordine delle chiavi di JS: prima le chiavi indice di array
//!   ("0", "10"...) in ordine numerico, poi le altre in ordine di inserimento;
//!   una chiave ripetuta tiene la posizione della prima e il valore
//!   dell'ultima (come `JSON.parse`);
//! - parser, serializzatore e distruttore iterativi: un body da 512 KB di
//!   `[[[[...` non consuma lo stack (V8 accetta qualunque profondita').

use std::collections::HashMap;

use crate::util::js_num;

/// Stringa JavaScript: unita' UTF-16.
pub type JStr = Vec<u16>;

pub fn jstr(s: &str) -> JStr {
    s.encode_utf16().collect()
}

#[derive(Debug, PartialEq)]
pub enum V {
    Null,
    Bool(bool),
    Num(f64),
    Str(JStr),
    Arr(Vec<V>),
    Obj(Vec<(JStr, V)>),
}

impl Drop for V {
    /// Distruzione senza ricorsione: i figli finiscono su uno stack esplicito.
    fn drop(&mut self) {
        let mut stack: Vec<V> = Vec::new();
        take_children(self, &mut stack);
        while let Some(mut v) = stack.pop() {
            take_children(&mut v, &mut stack);
        }
    }
}

fn take_children(v: &mut V, stack: &mut Vec<V>) {
    match v {
        V::Arr(items) => stack.append(items),
        V::Obj(fields) => stack.extend(fields.drain(..).map(|(_, v)| v)),
        _ => {}
    }
}

/// `typeof` del validatore di events-v2.js (`typeOf`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Kind {
    Null,
    Array,
    Integer,
    Number,
    NonFinite,
    Boolean,
    String,
    Object,
}

impl V {
    pub fn kind(&self) -> Kind {
        match self {
            V::Null => Kind::Null,
            V::Arr(_) => Kind::Array,
            V::Num(n) if !n.is_finite() => Kind::NonFinite,
            V::Num(n) if n.fract() == 0.0 => Kind::Integer,
            V::Num(_) => Kind::Number,
            V::Bool(_) => Kind::Boolean,
            V::Str(_) => Kind::String,
            V::Obj(_) => Kind::Object,
        }
    }

    /// Proprieta' propria (`Object.hasOwn(o, k) ? o[k] : undefined`).
    pub fn get(&self, key: &str) -> Option<&V> {
        match self {
            V::Obj(fields) => fields.iter().find(|(k, _)| eq_str(k, key)).map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn as_arr(&self) -> Option<&[V]> {
        match self {
            V::Arr(a) => Some(a),
            _ => None,
        }
    }

    pub fn as_num(&self) -> Option<f64> {
        match self {
            V::Num(n) => Some(*n),
            _ => None,
        }
    }

    pub fn is_str(&self, s: &str) -> bool {
        matches!(self, V::Str(x) if eq_str(x, s))
    }

    /// `JSON.stringify(this)`.
    pub fn to_json(&self) -> String {
        let mut out = String::new();
        write_json(self, &mut out);
        out
    }
}

pub fn eq_str(a: &[u16], b: &str) -> bool {
    a.iter().copied().eq(b.encode_utf16())
}

/// `===` fra valori: primitivi per valore, oggetti e array per identita'.
pub fn strict_eq(a: Option<&V>, b: Option<&V>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(V::Null), Some(V::Null)) => true,
        (Some(V::Bool(x)), Some(V::Bool(y))) => x == y,
        (Some(V::Num(x)), Some(V::Num(y))) => x == y,
        (Some(V::Str(x)), Some(V::Str(y))) => x == y,
        (Some(x @ (V::Arr(_) | V::Obj(_))), Some(y)) => std::ptr::eq(x, y),
        _ => false,
    }
}

/// Valore di verita' di JavaScript (`undefined` = None).
pub fn truthy(v: Option<&V>) -> bool {
    match v {
        None | Some(V::Null) => false,
        Some(V::Bool(b)) => *b,
        Some(V::Num(n)) => *n != 0.0 && !n.is_nan(),
        Some(V::Str(s)) => !s.is_empty(),
        Some(V::Arr(_) | V::Obj(_)) => true,
    }
}

/// `ToNumber` per i confronti `<=`: None = NaN.
pub fn to_number(v: Option<&V>) -> Option<f64> {
    match v {
        None => None,
        Some(V::Null) => Some(0.0),
        Some(V::Bool(b)) => Some(if *b { 1.0 } else { 0.0 }),
        Some(V::Num(n)) => (!n.is_nan()).then_some(*n),
        Some(V::Str(s)) => crate::util::js_number(&String::from_utf16_lossy(s)),
        Some(V::Arr(_) | V::Obj(_)) => None,
    }
}

// ============================================================================
// ORDINE DELLE CHIAVI
// ============================================================================

/// Indice di array (ES): "0" o cifre senza zeri iniziali, valore <= 2^32-2.
fn array_index(k: &[u16]) -> Option<u32> {
    if k.is_empty() || k.len() > 10 || (k.len() > 1 && k[0] == u16::from(b'0')) {
        return None;
    }
    let mut n: u64 = 0;
    for &c in k {
        if !(u16::from(b'0')..=u16::from(b'9')).contains(&c) {
            return None;
        }
        n = n * 10 + u64::from(c - u16::from(b'0'));
    }
    (n <= 4_294_967_294).then_some(n as u32)
}

/// Oggetto in costruzione con la semantica di `CreateDataProperty`.
#[derive(Default)]
pub struct ObjBuilder {
    fields: Vec<(JStr, V)>,
    /// Indice per chiave, creato solo oltre poche chiavi (oggetti ostili con
    /// migliaia di chiavi: niente O(n^2)).
    index: Option<HashMap<JStr, usize>>,
}

const INDEX_FROM: usize = 16;

impl ObjBuilder {
    pub fn insert(&mut self, k: JStr, v: V) {
        let pos = match &self.index {
            Some(ix) => ix.get(&k).copied(),
            None => self.fields.iter().position(|(x, _)| *x == k),
        };
        if let Some(i) = pos {
            self.fields[i].1 = v;
            return;
        }
        if let Some(ix) = &mut self.index {
            ix.insert(k.clone(), self.fields.len());
        }
        self.fields.push((k, v));
        if self.index.is_none() && self.fields.len() > INDEX_FROM {
            self.index = Some(self.fields.iter().enumerate().map(|(i, (k, _))| (k.clone(), i)).collect());
        }
    }

    /// Ordine finale di `Object.keys`: indici di array crescenti, poi il resto
    /// nell'ordine di inserimento.
    pub fn finish(self) -> V {
        let mut fields = self.fields;
        if fields.iter().any(|(k, _)| array_index(k).is_some()) {
            let mut idx: Vec<(u32, (JStr, V))> = Vec::new();
            let mut rest: Vec<(JStr, V)> = Vec::new();
            for (k, v) in fields.drain(..) {
                match array_index(&k) {
                    Some(n) => idx.push((n, (k, v))),
                    None => rest.push((k, v)),
                }
            }
            idx.sort_by_key(|(n, _)| *n);
            fields = idx.into_iter().map(|(_, f)| f).chain(rest).collect();
        }
        V::Obj(fields)
    }
}

/// `{ ...obj, [k]: v }` su un oggetto gia' finito (posizione invariata se la
/// chiave c'e' gia', altrimenti in fondo; le chiavi usate qui non sono indici).
pub fn obj_set(obj: &mut V, k: &str, v: V) {
    if let V::Obj(fields) = obj {
        if let Some(slot) = fields.iter_mut().find(|(x, _)| eq_str(x, k)) {
            slot.1 = v;
        } else {
            fields.push((jstr(k), v));
        }
    }
}

// ============================================================================
// PARSER (JSON.parse)
// ============================================================================

enum Frame {
    Arr(Vec<V>),
    Obj(ObjBuilder, JStr),
}

struct P<'a> {
    s: &'a [u16],
    i: usize,
}

const QUOTE: u16 = b'"' as u16;
const BSLASH: u16 = b'\\' as u16;

impl P<'_> {
    fn peek(&self) -> Option<u16> {
        self.s.get(self.i).copied()
    }

    fn ws(&mut self) {
        while let Some(c) = self.peek() {
            if c == 0x20 || c == 0x09 || c == 0x0A || c == 0x0D {
                self.i += 1;
            } else {
                break;
            }
        }
    }

    fn eat(&mut self, c: u8) -> bool {
        if self.peek() == Some(u16::from(c)) {
            self.i += 1;
            true
        } else {
            false
        }
    }

    fn lit(&mut self, word: &str) -> bool {
        let w: Vec<u16> = word.encode_utf16().collect();
        if self.s[self.i..].starts_with(&w) {
            self.i += w.len();
            true
        } else {
            false
        }
    }

    fn string(&mut self) -> Result<JStr, ()> {
        // self.s[self.i] == '"'
        self.i += 1;
        let mut out = Vec::new();
        loop {
            let c = self.peek().ok_or(())?;
            self.i += 1;
            match c {
                QUOTE => return Ok(out),
                BSLASH => {
                    let e = self.peek().ok_or(())?;
                    self.i += 1;
                    let u = match u8::try_from(e).unwrap_or(0) {
                        b'"' => QUOTE,
                        b'\\' => BSLASH,
                        b'/' => u16::from(b'/'),
                        b'b' => 0x08,
                        b'f' => 0x0C,
                        b'n' => 0x0A,
                        b'r' => 0x0D,
                        b't' => 0x09,
                        b'u' => {
                            let h = self.s.get(self.i..self.i + 4).ok_or(())?;
                            let mut v: u16 = 0;
                            for &d in h {
                                let d = u8::try_from(d).map_err(|_| ())?;
                                let x = (d as char).to_digit(16).ok_or(())?;
                                v = v * 16 + x as u16;
                            }
                            self.i += 4;
                            v
                        }
                        _ => return Err(()),
                    };
                    out.push(u);
                }
                c if c < 0x20 => return Err(()),
                c => out.push(c),
            }
        }
    }

    fn number(&mut self) -> Result<f64, ()> {
        let start = self.i;
        let digit = |c: Option<u16>| c.is_some_and(|c| (0x30..=0x39).contains(&c));
        self.eat(b'-');
        match self.peek() {
            Some(0x30) => self.i += 1,
            c if digit(c) => {
                while digit(self.peek()) {
                    self.i += 1;
                }
            }
            _ => return Err(()),
        }
        if self.eat(b'.') {
            if !digit(self.peek()) {
                return Err(());
            }
            while digit(self.peek()) {
                self.i += 1;
            }
        }
        if matches!(self.peek(), Some(0x65 | 0x45)) {
            self.i += 1;
            if matches!(self.peek(), Some(0x2B | 0x2D)) {
                self.i += 1;
            }
            if !digit(self.peek()) {
                return Err(());
            }
            while digit(self.peek()) {
                self.i += 1;
            }
        }
        // Solo ASCII qui: la conversione non perde nulla. Il parse di Rust e'
        // arrotondato correttamente come quello di V8 (1e400 → Infinity).
        let txt: String = self.s[start..self.i].iter().map(|&c| c as u8 as char).collect();
        txt.parse::<f64>().map_err(|_| ())
    }

    fn key(&mut self) -> Result<JStr, ()> {
        self.ws();
        if self.peek() != Some(QUOTE) {
            return Err(());
        }
        let k = self.string()?;
        self.ws();
        if !self.eat(b':') {
            return Err(());
        }
        Ok(k)
    }
}

/// `JSON.parse(text)` su unita' UTF-16. Err(()) = SyntaxError.
pub fn parse(text: &[u16]) -> Result<V, ()> {
    let mut p = P { s: text, i: 0 };
    let mut stack: Vec<Frame> = Vec::new();
    'value: loop {
        p.ws();
        let mut value = match p.peek().ok_or(())? {
            0x7B => {
                p.i += 1;
                p.ws();
                if p.eat(b'}') {
                    V::Obj(Vec::new())
                } else {
                    let k = p.key()?;
                    stack.push(Frame::Obj(ObjBuilder::default(), k));
                    continue 'value;
                }
            }
            0x5B => {
                p.i += 1;
                p.ws();
                if p.eat(b']') {
                    V::Arr(Vec::new())
                } else {
                    stack.push(Frame::Arr(Vec::new()));
                    continue 'value;
                }
            }
            QUOTE => V::Str(p.string()?),
            0x74 if p.lit("true") => V::Bool(true),
            0x66 if p.lit("false") => V::Bool(false),
            0x6E if p.lit("null") => V::Null,
            0x2D | 0x30..=0x39 => V::Num(p.number()?),
            _ => return Err(()),
        };
        // Un valore e' completo: lo si aggancia al contenitore in cima.
        loop {
            match stack.last_mut() {
                None => {
                    p.ws();
                    return if p.i == text.len() { Ok(value) } else { Err(()) };
                }
                Some(Frame::Arr(items)) => {
                    items.push(value);
                    p.ws();
                    if p.eat(b',') {
                        continue 'value;
                    }
                    if !p.eat(b']') {
                        return Err(());
                    }
                    match stack.pop() {
                        Some(Frame::Arr(items)) => value = V::Arr(items),
                        _ => return Err(()),
                    }
                }
                Some(Frame::Obj(b, k)) => {
                    b.insert(std::mem::take(k), value);
                    p.ws();
                    if p.eat(b',') {
                        *k = p.key()?;
                        continue 'value;
                    }
                    if !p.eat(b'}') {
                        return Err(());
                    }
                    match stack.pop() {
                        Some(Frame::Obj(b, _)) => value = b.finish(),
                        _ => return Err(()),
                    }
                }
            }
        }
    }
}

/// Comodo per i test e lo schema incorporato.
pub fn parse_str(s: &str) -> Result<V, ()> {
    parse(&jstr(s))
}

// ============================================================================
// SERIALIZZATORE (JSON.stringify)
// ============================================================================

/// Scrive una stringa JS come letterale JSON (JSON.stringify ben formato:
/// coppie surrogate in UTF-8, surrogati spaiati come `\udXXX`).
pub fn write_jstr(s: &[u16], out: &mut String) {
    out.push('"');
    for r in char::decode_utf16(s.iter().copied()) {
        match r {
            Ok('"') => out.push_str("\\\""),
            Ok('\\') => out.push_str("\\\\"),
            Ok('\u{8}') => out.push_str("\\b"),
            Ok('\u{c}') => out.push_str("\\f"),
            Ok('\n') => out.push_str("\\n"),
            Ok('\r') => out.push_str("\\r"),
            Ok('\t') => out.push_str("\\t"),
            Ok(c) if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            Ok(c) => out.push(c),
            Err(e) => out.push_str(&format!("\\u{:04x}", e.unpaired_surrogate())),
        }
    }
    out.push('"');
}

pub fn write_str(s: &str, out: &mut String) {
    write_jstr(&jstr(s), out);
}

enum Work<'a> {
    Val(&'a V),
    Key(&'a [u16]),
    Raw(&'static str),
}

/// `JSON.stringify(v)` senza ricorsione.
pub fn write_json(v: &V, out: &mut String) {
    let mut stack = vec![Work::Val(v)];
    while let Some(w) = stack.pop() {
        match w {
            Work::Raw(s) => out.push_str(s),
            Work::Key(k) => {
                write_jstr(k, out);
                out.push(':');
            }
            Work::Val(v) => match v {
                V::Null => out.push_str("null"),
                V::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
                V::Num(n) if n.is_finite() => out.push_str(&js_num(*n)),
                V::Num(_) => out.push_str("null"),
                V::Str(s) => write_jstr(s, out),
                V::Arr(items) => {
                    out.push('[');
                    stack.push(Work::Raw("]"));
                    for (i, it) in items.iter().enumerate().rev() {
                        stack.push(Work::Val(it));
                        if i > 0 {
                            stack.push(Work::Raw(","));
                        }
                    }
                }
                V::Obj(fields) => {
                    out.push('{');
                    stack.push(Work::Raw("}"));
                    for (i, (k, v)) in fields.iter().enumerate().rev() {
                        stack.push(Work::Val(v));
                        stack.push(Work::Key(k));
                        if i > 0 {
                            stack.push(Work::Raw(","));
                        }
                    }
                }
            },
        }
    }
}

// ============================================================================
// COSTRUZIONE DI OGGETTI IN USCITA (res.json)
// ============================================================================

/// Oggetto JSON in uscita con chiavi nell'ordine di inserimento.
pub struct Out(String, bool);

impl Out {
    pub fn obj() -> Out {
        Out(String::from("{"), true)
    }

    fn key(&mut self, k: &str) {
        if !self.1 {
            self.0.push(',');
        }
        self.1 = false;
        write_str(k, &mut self.0);
        self.0.push(':');
    }

    pub fn str(mut self, k: &str, v: &str) -> Out {
        self.key(k);
        write_str(v, &mut self.0);
        self
    }

    pub fn jstr(mut self, k: &str, v: &[u16]) -> Out {
        self.key(k);
        write_jstr(v, &mut self.0);
        self
    }

    pub fn num(mut self, k: &str, v: f64) -> Out {
        self.key(k);
        self.0.push_str(&if v.is_finite() { js_num(v) } else { "null".into() });
        self
    }

    pub fn end(mut self) -> String {
        self.0.push('}');
        self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rt(s: &str) -> String {
        parse_str(s).map(|v| v.to_json()).unwrap_or_else(|_| "ERR".into())
    }

    #[test]
    fn come_json_parse_e_stringify() {
        assert_eq!(rt(r#" {"a":[1,2.5,-0,true,null],"b":"x\"\u00e8\ud83d\ude00"} "#), "{\"a\":[1,2.5,0,true,null],\"b\":\"x\\\"è😀\"}");
        assert_eq!(rt(r#"{"a":1,"b":2,"a":3}"#), r#"{"a":3,"b":2}"#);
        assert_eq!(rt(r#"{"zzz":1,"10":2,"2":3,"x":4,"02":5}"#), r#"{"2":3,"10":2,"zzz":1,"x":4,"02":5}"#);
        assert_eq!(rt(r#"["\ud800x","\u001f\u007f"]"#), "[\"\\ud800x\",\"\\u001f\u{7f}\"]");
        assert_eq!(rt("[1e400,1E2,1.0,1e-7,1e21,123456789012345678901234]"), "[null,100,1,1e-7,1e+21,1.2345678901234569e+23]");
        assert_eq!(rt(r#"{"__proto__":{"a":1}}"#), r#"{"__proto__":{"a":1}}"#);
        assert_eq!(rt("\"\\/\""), "\"/\"");
        for bad in ["{bad", "[1,]", "01", "1.", "\"a\nb\"", "\"\\x\"", "{\"a\" 1}", "", "tru", "[1] 2", "-", "+1", "{,}", "[,1]", "{\"a\":1,}", " ", "\"\\u12\"", "1e", ".5", "NaN"] {
            assert!(parse_str(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn profondita_arbitraria_senza_stack() {
        let n = 600_000;
        let deep = format!("{}{}", "[".repeat(n), "]".repeat(n));
        let v = parse_str(&deep).unwrap();
        assert_eq!(v.to_json().len(), 2 * n);
        drop(v);
        let deep_obj = format!("{}1{}", "{\"a\":".repeat(n), "}".repeat(n));
        assert!(parse_str(&deep_obj).is_ok());
        assert!(parse_str(&"[".repeat(n)).is_err());
    }

    #[test]
    fn molte_chiavi_duplicate_senza_quadratico() {
        let mut s = String::from("{");
        for i in 0..50_000 {
            s.push_str(&format!("\"k{}\":{i},", i % 1000));
        }
        s.push_str("\"z\":0}");
        let v = parse_str(&s).unwrap();
        match &v {
            V::Obj(f) => assert_eq!(f.len(), 1001),
            _ => panic!(),
        }
        assert_eq!(v.get("k999").and_then(V::as_num), Some(49_999.0));
    }

    #[test]
    fn kind_come_typeof() {
        assert_eq!(parse_str("2.0").unwrap().kind(), Kind::Integer);
        assert_eq!(parse_str("2e0").unwrap().kind(), Kind::Integer);
        assert_eq!(parse_str("-0").unwrap().kind(), Kind::Integer);
        assert_eq!(parse_str("2.5").unwrap().kind(), Kind::Number);
        assert_eq!(parse_str("1e400").unwrap().kind(), Kind::NonFinite);
    }
}
