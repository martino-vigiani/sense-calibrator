//! `req.is('application/json')` e `express.json({ limit })` di Express 5
//! (type-is 2.1, content-type 2.0, body-parser 2.3, raw-body 3, iconv-lite
//! 0.7): stessi controlli di tipo, charset, Content-Encoding (gzip/deflate),
//! limite (sul body decodificato) e stessi errori.
//!
//! Il decompressore incrementale viene da
//! `gattoserver/Backend-rs/src/http/body.rs` (stesso autore), adattato.

use miniz_oxide::inflate::stream::{InflateState, inflate};
use miniz_oxide::{DataFormat, MZError, MZFlush, MZStatus};

use crate::http::{BodyError, Req};
use crate::js::{JStr, V};

// ============================================================================
// CONTENT-TYPE
// ============================================================================

/// `content-type` 2.0 `parse(header).type`: tutto fino al primo `;`, senza
/// spazi/tab ai lati, in minuscolo.
fn media_type(header: &str) -> String {
    let t = header.split(';').next().unwrap_or("");
    t.trim_matches([' ', '\t']).to_lowercase()
}

/// `media-typer` 1.1 `test`: `^ *type/subtype *$` con i caratteri ammessi.
fn typer_test(t: &str) -> bool {
    let t = t.trim_start_matches(' ').trim_end_matches(' ');
    let Some((ty, sub)) = t.split_once('/') else { return false };
    let first_ok = |s: &str| s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric);
    let ty_ok = first_ok(ty) && ty.len() <= 127 && ty.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$&^_-".contains(&b));
    let sub_ok = first_ok(sub) && sub.len() <= 127 && sub.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&b));
    ty_ok && sub_ok
}

/// `type-is` hasBody: Transfer-Encoding presente o `!isNaN(Content-Length)`.
pub fn has_body(req: &Req) -> bool {
    req.header("transfer-encoding").is_some() || req.header("content-length").is_some_and(|v| crate::util::js_number(&v).is_some())
}

/// `req.is('application/json')` (o lo shouldParse di express.json): None se
/// la richiesta non ha body (type-is restituisce null), altrimenti se il
/// tipo combacia.
pub fn is_json(req: &Req) -> Option<bool> {
    is_type(req, "application/json")
}

/// `req.is(wanted)` per un tipo scritto per intero.
pub fn is_type(req: &Req, wanted: &str) -> Option<bool> {
    if !has_body(req) {
        return None;
    }
    let Some(ct) = req.header("content-type") else { return Some(false) };
    if ct.is_empty() {
        return Some(false);
    }
    let t = media_type(&ct);
    Some(typer_test(&t) && t == wanted)
}

/// Parametro del Content-Type come `content-type` 2.0 (la prima occorrenza
/// vince, chiave in minuscolo, valore fra virgolette con escape `\x`).
fn content_type_param(header: &str, name: &str) -> Option<String> {
    let h: Vec<char> = header.chars().collect();
    let len = h.len();
    let ows = |c: char| c == ' ' || c == '\t';
    let mut index = h.iter().position(|&c| c == ';')?;
    let mut found: Option<String> = None;
    'param: while index < len {
        index += 1;
        while index < len && ows(h[index]) {
            index += 1;
        }
        let key_start = index;
        while index < len {
            let c = h[index];
            if c == ';' {
                continue 'param;
            }
            if c == '=' {
                let mut key_end = index;
                while key_end > key_start && ows(h[key_end - 1]) {
                    key_end -= 1;
                }
                let key: String = h[key_start..key_end].iter().collect::<String>().to_lowercase();
                index += 1;
                while index < len && ows(h[index]) {
                    index += 1;
                }
                if index < len && h[index] == '"' {
                    index += 1;
                    let mut value = String::new();
                    let mut closed = false;
                    while index < len {
                        let c = h[index];
                        index += 1;
                        if c == '"' {
                            while index < len && h[index] != ';' {
                                index += 1;
                            }
                            closed = true;
                            break;
                        }
                        if c == '\\' && index < len {
                            value.push(h[index]);
                            index += 1;
                            continue;
                        }
                        value.push(c);
                    }
                    if closed && key == name && found.is_none() {
                        found = Some(value);
                    }
                    continue 'param;
                }
                let value_start = index;
                while index < len && h[index] != ';' {
                    index += 1;
                }
                if key == name && found.is_none() {
                    let mut value_end = index;
                    while value_end > value_start && ows(h[value_end - 1]) {
                        value_end -= 1;
                    }
                    found = Some(h[value_start..value_end].iter().collect());
                }
                continue 'param;
            }
            index += 1;
        }
    }
    found
}

/// `getCharset(req) || 'utf-8'` di body-parser.
fn charset(req: &Req) -> String {
    req.header("content-type")
        .and_then(|ct| content_type_param(&ct, "charset"))
        .map(|c| c.to_lowercase())
        .filter(|c| !c.is_empty())
        .unwrap_or_else(|| "utf-8".to_string())
}

/// Codifica di iconv-lite dopo `canonicalizeEncoding` (minuscolo, via tutto
/// cio' che non e' alfanumerico, via un `:dddd` finale).
#[derive(Clone, Copy, PartialEq, Debug)]
enum Enc {
    Utf8,
    Utf16Le,
    Utf16Be,
    Utf16,
    Utf32Le,
    Utf32Be,
    Utf32,
}

fn canonical(enc: &str) -> String {
    let lower = enc.to_lowercase();
    let b = lower.as_bytes();
    let cut = if b.len() >= 5 && b[b.len() - 5] == b':' && b[b.len() - 4..].iter().all(u8::is_ascii_digit) { b.len() - 5 } else { b.len() };
    lower[..cut].chars().filter(char::is_ascii_alphanumeric).collect()
}

/// None = iconv non la conosce (o e' utf-7: vedi DEVIAZIONI.md) → 415.
fn encoding(cs: &str) -> Option<Enc> {
    Some(match canonical(cs).as_str() {
        "utf8" | "unicode11utf8" => Enc::Utf8,
        "utf16le" | "ucs2" => Enc::Utf16Le,
        "utf16be" => Enc::Utf16Be,
        "utf16" => Enc::Utf16,
        "utf32le" | "ucs4le" => Enc::Utf32Le,
        "utf32be" | "ucs4be" => Enc::Utf32Be,
        "utf32" | "ucs4" => Enc::Utf32,
        _ => return None,
    })
}

/// Decodifica come iconv-lite in unita' UTF-16 (le stringhe di JS), con il
/// BOM iniziale tolto (`stripBOM`). Byte non validi = U+FFFD.
fn decode(raw: &[u8], enc: Enc) -> JStr {
    let units16 = |be: bool| -> JStr {
        let mut u: JStr = raw
            .chunks_exact(2)
            .map(|c| if be { u16::from_be_bytes([c[0], c[1]]) } else { u16::from_le_bytes([c[0], c[1]]) })
            .collect();
        if raw.len() % 2 == 1 {
            u.push(0xFFFD);
        }
        u
    };
    let units32 = |be: bool| -> JStr {
        let mut out = JStr::with_capacity(raw.len() / 2);
        for c in raw.chunks(4) {
            if c.len() < 4 {
                out.push(0xFFFD);
                continue;
            }
            let v = if be { u32::from_be_bytes([c[0], c[1], c[2], c[3]]) } else { u32::from_le_bytes([c[0], c[1], c[2], c[3]]) };
            match char::from_u32(v) {
                Some(ch) => {
                    let mut buf = [0u16; 2];
                    out.extend_from_slice(ch.encode_utf16(&mut buf));
                }
                // iconv-lite: i surrogati restano unita' singole.
                None if (0xD800..0xE000).contains(&v) => out.push(v as u16),
                None => out.push(0xFFFD),
            }
        }
        out
    };
    let mut out = match enc {
        Enc::Utf8 => String::from_utf8_lossy(raw).encode_utf16().collect(),
        Enc::Utf16Le => units16(false),
        Enc::Utf16Be => units16(true),
        Enc::Utf16 => units16(detect_utf16_be(raw)),
        Enc::Utf32Le => units32(false),
        Enc::Utf32Be => units32(true),
        Enc::Utf32 => units32(detect_utf32_be(raw)),
    };
    if out.first() == Some(&0xFEFF) {
        out.remove(0);
    }
    out
}

/// `detectEncoding` di iconv-lite per "utf-16": BOM, altrimenti conta i
/// caratteri ASCII nelle prime coppie (al piu' 100 byte); default LE.
fn detect_utf16_be(b: &[u8]) -> bool {
    if b.len() >= 2 {
        if b[0] == 0xFE && b[1] == 0xFF {
            return true;
        }
        if b[0] == 0xFF && b[1] == 0xFE {
            return false;
        }
    }
    let (mut le, mut be) = (0, 0);
    for c in b[..b.len().min(100)].chunks_exact(2) {
        if c[0] == 0 && c[1] != 0 {
            be += 1;
        }
        if c[0] != 0 && c[1] == 0 {
            le += 1;
        }
    }
    be > le
}

/// Lo stesso per "utf-32": BOM, altrimenti conta i code point validi in
/// ciascuna ipotesi; default LE.
fn detect_utf32_be(b: &[u8]) -> bool {
    if b.len() >= 4 {
        if b[..4] == [0, 0, 0xFE, 0xFF] {
            return true;
        }
        if b[..4] == [0xFF, 0xFE, 0, 0] {
            return false;
        }
    }
    let (mut inv_le, mut inv_be, mut bmp_le, mut bmp_be) = (0, 0, 0, 0);
    for c in b[..b.len().min(100)].chunks_exact(4) {
        if c[3] != 0 || c[2] > 0x10 {
            inv_le += 1;
        }
        if c[0] != 0 || c[1] > 0x10 {
            inv_be += 1;
        }
        if c[3] == 0 && c[2] == 0 && (c[1] != 0 || c[0] != 0) {
            bmp_le += 1;
        }
        if (c[0] == 0 && c[1] == 0) && (c[2] != 0 || c[3] != 0) {
            bmp_be += 1;
        }
    }
    if bmp_be - inv_be > bmp_le - inv_le {
        return true;
    }
    false
}

// ============================================================================
// LETTURA DEL BODY
// ============================================================================

/// Margine sul body compresso oltre il limite del decompresso (body-parser
/// limita solo il decompresso): senza tetto chiunque potrebbe far
/// bufferizzare megabyte prima del rifiuto.
const COMPRESSED_SLACK: usize = 64 * 1024;
const GZIP_HEADER_MAX: usize = 64 * 1024;

/// Errore di body-parser: status e `err.type` (per la riga di log).
pub fn too_large() -> BodyError {
    BodyError { status: 413, kind: "entity.too.large" }
}

async fn read_decoded(req: &mut Req, limit: usize) -> Result<Vec<u8>, BodyError> {
    // `(req.headers['content-encoding'] || 'identity').toLowerCase()`: vuoto = identity.
    let encoding = req.header("content-encoding").filter(|e| !e.is_empty()).map(|e| e.to_lowercase()).unwrap_or_else(|| "identity".into());
    match encoding.as_str() {
        "identity" => {
            let declared = req.header("content-length").and_then(|v| v.trim().parse::<u64>().ok());
            if declared.is_some_and(|n| n > limit as u64) {
                return Err(too_large());
            }
            req.read_raw(limit).await
        }
        "gzip" | "deflate" => {
            let mut inf = Inflater::new(encoding == "gzip", limit);
            let mut compressed = 0usize;
            loop {
                match req.next_chunk().await? {
                    Some(chunk) => {
                        compressed += chunk.len();
                        if compressed > limit + COMPRESSED_SLACK {
                            return Err(too_large());
                        }
                        inf.feed(&chunk)?;
                        if inf.ignoring() {
                            // Node chiude qui lo stream decompresso: il resto
                            // del body non si legge (lo scarta la risposta).
                            return inf.finish();
                        }
                    }
                    None => return inf.finish(),
                }
            }
        }
        // br: vedi DEVIAZIONI.md. Gli altri: come body-parser.
        _ => Err(BodyError { status: 415, kind: "encoding.unsupported" }),
    }
}

/// `express.json({ limit })` (strict). Ok(None) = il parser salta la
/// richiesta (niente body o tipo diverso): `req.body` resta undefined.
pub async fn parse_json(req: &mut Req, limit: usize) -> Result<Option<V>, BodyError> {
    if is_json(req) != Some(true) {
        return Ok(None);
    }
    let cs = charset(req);
    if !cs.starts_with("utf-") {
        return Err(BodyError { status: 415, kind: "charset.unsupported" });
    }
    let Some(enc) = encoding(&cs) else {
        return Err(BodyError { status: 415, kind: "charset.unsupported" });
    };
    let raw = read_decoded(req, limit).await?;
    let text = decode(&raw, enc);
    drop(raw);
    if text.is_empty() {
        // body-parser: body vuoto = {}
        return Ok(Some(V::Obj(Vec::new())));
    }
    // strict: il primo carattere non bianco deve essere '{' o '['.
    let first = text.iter().find(|&&c| !matches!(c, 0x20 | 0x09 | 0x0A | 0x0D));
    if !matches!(first, Some(0x7B | 0x5B)) {
        return Err(BodyError { status: 400, kind: "entity.parse.failed" });
    }
    crate::js::parse(&text).map(Some).map_err(|_| BodyError { status: 400, kind: "entity.parse.failed" })
}

// ============================================================================
// GZIP / DEFLATE
// ============================================================================

/// zlib → `createError(400, err)` senza type: nel log `Error 400`.
fn zlib_error() -> BodyError {
    BodyError { status: 400, kind: "Error" }
}

/// Lunghezza dell'header gzip (RFC 1952). Ok(None) = servono altri byte.
fn gzip_header_len(b: &[u8]) -> Result<Option<usize>, BodyError> {
    if (!b.is_empty() && b[0] != 0x1f) || (b.len() >= 2 && b[1] != 0x8b) {
        return Err(zlib_error());
    }
    if b.len() < 10 {
        return Ok(None);
    }
    if b[2] != 8 {
        return Err(zlib_error());
    }
    let flags = b[3];
    let mut i = 10usize;
    if flags & 0x04 != 0 {
        let (Some(&lo), Some(&hi)) = (b.get(i), b.get(i + 1)) else { return Ok(None) };
        i += 2 + (usize::from(lo) | usize::from(hi) << 8);
    }
    for flag in [0x08u8, 0x10] {
        if flags & flag != 0 {
            match b.get(i..).and_then(|r| r.iter().position(|&c| c == 0)) {
                Some(p) => i += p + 1,
                None => return Ok(None),
            }
        }
    }
    if flags & 0x02 != 0 {
        i += 2;
    }
    Ok((b.len() >= i).then_some(i))
}

#[derive(PartialEq)]
enum Phase {
    /// Header gzip (o zlib) ancora incompleto in `pending`.
    Header,
    Body,
    /// gzip: CRC32 + ISIZE del membro in `pending`.
    Trailer,
    /// Membro finito: per gzip un byte non nullo apre un altro membro.
    Done,
    /// Fine dei dati utili: Node chiude lo stream e ignora il resto.
    Ignored,
}

/// Decompressore gzip/zlib incrementale con limite sull'uscita, con le
/// regole di `zlib` di Node: piu' membri gzip concatenati, zeri di
/// riempimento dopo un membro (da li' in poi tutto ignorato), testo dopo un
/// membro = errore di header; per zlib quello che segue la fine e' ignorato.
struct Inflater {
    gzip: bool,
    limit: usize,
    state: Box<InflateState>,
    phase: Phase,
    pending: Vec<u8>,
    /// Inizio in `out` del membro gzip corrente (per il CRC).
    member_start: usize,
    out: Vec<u8>,
    buf: Vec<u8>,
}

impl Inflater {
    fn new(gzip: bool, limit: usize) -> Inflater {
        let fmt = if gzip { DataFormat::Raw } else { DataFormat::Zlib };
        Inflater {
            gzip,
            limit,
            state: InflateState::new_boxed(fmt),
            phase: Phase::Header,
            pending: Vec::new(),
            member_start: 0,
            out: Vec::new(),
            buf: vec![0u8; 32 * 1024],
        }
    }

    fn ignoring(&self) -> bool {
        self.phase == Phase::Ignored
    }

    fn feed(&mut self, chunk: &[u8]) -> Result<(), BodyError> {
        // `input[off..]` = byte ancora da consumare; dopo un header diventa
        // il resto gia' accumulato in `pending`.
        let mut input: std::borrow::Cow<'_, [u8]> = std::borrow::Cow::Borrowed(chunk);
        let mut off = 0usize;
        loop {
            match self.phase {
                Phase::Ignored => return Ok(()),
                Phase::Header => {
                    self.pending.extend_from_slice(&input[off..]);
                    let start = if self.gzip {
                        match gzip_header_len(&self.pending)? {
                            Some(n) => n,
                            None if self.pending.len() > GZIP_HEADER_MAX => return Err(zlib_error()),
                            None => return Ok(()),
                        }
                    } else {
                        if self.pending.len() < 2 {
                            return Ok(());
                        }
                        // Header zlib: CM = 8 e (CMF*256 + FLG) multiplo di 31.
                        let (cmf, flg) = (self.pending[0], self.pending[1]);
                        if cmf & 0x0f != 8 || (u16::from(cmf) * 256 + u16::from(flg)) % 31 != 0 {
                            return Err(zlib_error());
                        }
                        0 // l'header zlib lo legge miniz
                    };
                    self.phase = Phase::Body;
                    let rest = std::mem::take(&mut self.pending).split_off(start);
                    input = std::borrow::Cow::Owned(rest);
                    off = 0;
                }
                Phase::Body => {
                    let cur = &input[off..];
                    let r = inflate(&mut self.state, cur, &mut self.buf, MZFlush::None);
                    off += r.bytes_consumed;
                    let left = input.len() - off;
                    if self.out.len() + r.bytes_written > self.limit {
                        return Err(too_large());
                    }
                    self.out.extend_from_slice(&self.buf[..r.bytes_written]);
                    match r.status {
                        Ok(MZStatus::StreamEnd) => {
                            self.phase = if self.gzip { Phase::Trailer } else { Phase::Ignored };
                        }
                        Ok(_) => {
                            if left == 0 && r.bytes_written < self.buf.len() {
                                return Ok(());
                            }
                        }
                        Err(MZError::Buf) => {
                            if left == 0 {
                                return Ok(());
                            }
                        }
                        Err(_) => return Err(zlib_error()),
                    }
                }
                Phase::Trailer => {
                    let cur = &input[off..];
                    let take = (8 - self.pending.len()).min(cur.len());
                    self.pending.extend_from_slice(&cur[..take]);
                    off += take;
                    if self.pending.len() < 8 {
                        return Ok(());
                    }
                    let t = &self.pending;
                    let crc = u32::from_le_bytes([t[0], t[1], t[2], t[3]]);
                    let isize = u32::from_le_bytes([t[4], t[5], t[6], t[7]]);
                    let member = &self.out[self.member_start..];
                    if crc != crate::util::crc32(member) || isize != member.len() as u32 {
                        return Err(zlib_error());
                    }
                    self.pending.clear();
                    self.phase = Phase::Done;
                }
                Phase::Done => match input.get(off) {
                    None => return Ok(()),
                    Some(0) => {
                        self.phase = Phase::Ignored;
                        return Ok(());
                    }
                    Some(_) => {
                        // Un altro membro gzip.
                        self.state = InflateState::new_boxed(DataFormat::Raw);
                        self.member_start = self.out.len();
                        self.phase = Phase::Header;
                    }
                },
            }
        }
    }

    fn finish(self) -> Result<Vec<u8>, BodyError> {
        match self.phase {
            Phase::Done | Phase::Ignored => Ok(self.out),
            _ => Err(zlib_error()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parametri_del_content_type() {
        assert_eq!(content_type_param("application/json; charset=utf-8", "charset").as_deref(), Some("utf-8"));
        assert_eq!(content_type_param("application/json;charset=\"UTF-8\"", "charset").as_deref(), Some("UTF-8"));
        assert_eq!(content_type_param("application/json; charset", "charset"), None);
        assert_eq!(content_type_param("application/json; CHARSET = x ; charset=y", "charset").as_deref(), Some("x"));
        assert_eq!(content_type_param("application/json", "charset"), None);
        assert_eq!(media_type(" Application/JSON ; charset=x"), "application/json");
        assert!(typer_test("application/json"));
        assert!(!typer_test("application/json, text/plain"));
        assert!(!typer_test("application/"));
    }

    #[test]
    fn charset_e_decodifica() {
        assert_eq!(encoding("utf-8"), Some(Enc::Utf8));
        assert_eq!(encoding("utf-8:2000"), Some(Enc::Utf8));
        assert_eq!(encoding("utf-16"), Some(Enc::Utf16));
        assert_eq!(encoding("utf-8x"), None);
        assert_eq!(encoding("utf-7"), None);
        let le: Vec<u8> = "{\"a\":1}".encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
        let be: Vec<u8> = "{\"a\":1}".encode_utf16().flat_map(|u| u.to_be_bytes()).collect();
        assert_eq!(decode(&le, Enc::Utf16), crate::js::jstr("{\"a\":1}"));
        assert_eq!(decode(&be, Enc::Utf16), crate::js::jstr("{\"a\":1}"));
        assert_eq!(decode(b"\xEF\xBB\xBF{}", Enc::Utf8), crate::js::jstr("{}"));
    }
}
