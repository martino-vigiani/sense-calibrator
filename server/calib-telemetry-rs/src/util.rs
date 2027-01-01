//! Utility fatte in casa: SHA-1 (ETag), base64, CRC32 (gzip), numeri e date
//! in stile JavaScript, percent-encoding di `encodeurl`, escape HTML, byte
//! casuali, messaggi d'errore di sistema come quelli di Node.
//!
//! `b64_std_encode`, `encode_url`, `escape_html`, `iso_ms`, `js_num`,
//! `js_number`, `is_js_whitespace` e `civil_from_days` vengono da
//! `gattoserver/Backend-rs/crates/gutil/src/util.rs` (stesso autore), adattati.

use std::io::Read;
use std::time::{SystemTime, UNIX_EPOCH};

// ============================================================================
// SHA-1 (solo per l'ETag debole di Express, non per la sicurezza)
// ============================================================================

pub fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x6745_2301, 0xEFCD_AB89, 0x98BA_DCFE, 0x1032_5476, 0xC3D2_E1F0];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    let mut w = [0u32; 80];
    for block in msg.chunks_exact(64) {
        for (i, word) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let t = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = t;
        }
        for (x, y) in h.iter_mut().zip([a, b, c, d, e]) {
            *x = x.wrapping_add(y);
        }
    }
    let mut out = [0u8; 20];
    for (i, x) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&x.to_be_bytes());
    }
    out
}

const B64_STD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn b64_std_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(B64_STD[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// ETag debole di `res.send` di Express (pacchetto `etag`):
/// `W/"<lunghezza hex>-<sha1 base64 troncato a 27>"`.
pub fn weak_etag(body: &[u8]) -> String {
    let hash = b64_std_encode(&sha1(body));
    format!("W/\"{:x}-{}\"", body.len(), &hash[..27])
}

// ============================================================================
// CRC32 (coda dei body gzip, payload delle tracce)
// ============================================================================

pub fn crc32(data: &[u8]) -> u32 {
    // Una tabella di 256 voci: le parti delle tracce arrivano a 960 KB.
    const TABLE: [u32; 256] = crc_table();
    !data.iter().fold(0xFFFF_FFFFu32, |crc, &b| (crc >> 8) ^ TABLE[((crc ^ u32::from(b)) & 0xff) as usize])
}

const fn crc_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut crc = i as u32;
        let mut bit = 0;
        while bit < 8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
            bit += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
}

// ============================================================================
// BYTE CASUALI
// ============================================================================

/// Byte dal CSPRNG del kernel (`crypto.randomBytes`). `None` solo se
/// `/dev/urandom` non e' leggibile: il chiamante risponde 500 invece di
/// inventare codici prevedibili.
pub fn random_bytes(n: usize) -> Option<Vec<u8>> {
    let mut buf = vec![0u8; n];
    std::fs::File::open("/dev/urandom").ok()?.read_exact(&mut buf).ok()?;
    Some(buf)
}

// ============================================================================
// TEMPO
// ============================================================================

/// `Date.now()`.
pub fn now_ms() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_millis() as i64,
        Err(e) => -(e.duration().as_millis() as i64),
    }
}

/// Giorni dal 1970-01-01 -> (anno, mese 1-12, giorno 1-31). Algoritmo di
/// Howard Hinnant (civil_from_days).
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// `new Date(ms).toISOString()`: `2026-04-25T10:42:13.123Z` (anni 0-9999).
pub fn iso_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        y,
        m,
        d,
        rem / 3600,
        (rem / 60) % 60,
        rem % 60,
        millis
    )
}

/// `new Date(ms).toISOString().slice(0, 10)`.
pub fn iso_day(ms: i64) -> String {
    iso_ms(ms)[..10].to_string()
}

// ============================================================================
// NUMERI IN STILE JAVASCRIPT
// ============================================================================

/// `Number.prototype.toString()` (e quindi JSON.stringify e i template
/// literal): notazione esponenziale sotto 1e-6 e da 1e21 in su.
pub fn js_num(v: f64) -> String {
    if v.is_nan() {
        return "NaN".into();
    }
    if v.is_infinite() {
        return if v > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if v == 0.0 {
        return "0".into();
    }
    // Interi esatti solo sotto 2^53: oltre, JS scrive le cifre piu' corte
    // seguite da zeri (123456789012345683968 → "123456789012345680000").
    if v.fract() == 0.0 && v.abs() < 9_007_199_254_740_992.0 {
        return format!("{}", v as i64);
    }
    // `{:e}` da' la rappresentazione piu' corta che fa round-trip.
    let sci = format!("{:e}", v.abs());
    let (mant, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
    let exp: i32 = exp.parse().unwrap_or(0);
    let digits: String = mant.chars().filter(|c| c.is_ascii_digit()).collect();
    let k = digits.len() as i32;
    let n = exp + 1;
    let mut out = String::new();
    if v < 0.0 {
        out.push('-');
    }
    if k <= n && n <= 21 {
        out.push_str(&digits);
        out.extend(std::iter::repeat_n('0', (n - k) as usize));
    } else if 0 < n && n <= 21 {
        out.push_str(&digits[..n as usize]);
        out.push('.');
        out.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        out.extend(std::iter::repeat_n('0', (-n) as usize));
        out.push_str(&digits);
    } else {
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        out.push(if n > 0 { '+' } else { '-' });
        out.push_str(&(n - 1).abs().to_string());
    }
    out
}

/// `x.toFixed(1)` per valori finiti sotto 1e21: arrotondamento sul valore
/// decimale esatto del double, a parita' verso l'alto (Rust arrotonderebbe
/// al pari: 0.25 → "0.2", JS → "0.3").
pub fn to_fixed1(x: f64) -> String {
    if !x.is_finite() || x.abs() >= 1e21 {
        return js_num(x);
    }
    let neg = x < 0.0;
    // Espansione decimale esatta (un double ha al piu' 1074 cifre frazionarie).
    let exact = format!("{:.1100}", x.abs());
    let (int_part, frac) = exact.split_once('.').unwrap_or((&exact, ""));
    let first = frac.as_bytes().first().map_or(0, |b| b - b'0');
    let rest = &frac[1.min(frac.len())..];
    let mut n: u128 = int_part.parse::<u128>().unwrap_or(0) * 10 + u128::from(first);
    let round_up = match rest.as_bytes().first() {
        Some(b) if *b > b'5' => true,
        Some(b'5') => true, // >= meta': JS sceglie l'n piu' grande
        _ => false,
    };
    if round_up {
        n += 1;
    }
    let s = format!("{}.{}", n / 10, n % 10);
    if neg && n != 0 { format!("-{s}") } else { s }
}

pub fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{9}' | '\u{A}' | '\u{B}' | '\u{C}' | '\u{D}' | ' ' | '\u{A0}' | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'
    )
}

pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_whitespace)
}

/// Come `Number(string)`: None quando il risultato sarebbe NaN.
pub fn js_number(s: &str) -> Option<f64> {
    let t = js_trim(s);
    if t.is_empty() {
        return Some(0.0);
    }
    let radix = |p: &str, r: u32| -> Option<f64> {
        if p.is_empty() || !p.chars().all(|c| c.is_digit(r)) {
            return None;
        }
        let mut v = 0f64;
        for c in p.chars() {
            v = v * f64::from(r) + f64::from(c.to_digit(r)?);
        }
        Some(v)
    };
    let lower = t.to_ascii_lowercase();
    if let Some(p) = lower.strip_prefix("0x") {
        return radix(p, 16);
    }
    if let Some(p) = lower.strip_prefix("0o") {
        return radix(p, 8);
    }
    if let Some(p) = lower.strip_prefix("0b") {
        return radix(p, 2);
    }
    let body = t.strip_prefix(['+', '-']).unwrap_or(t);
    if body == "Infinity" {
        return Some(if t.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY });
    }
    // Solo letterali decimali: niente "inf"/"nan" che Rust accetterebbe.
    let bytes = body.as_bytes();
    let mut i = 0;
    let mut int_digits = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
        int_digits += 1;
    }
    let mut frac_digits = 0;
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
            frac_digits += 1;
        }
    }
    if int_digits + frac_digits == 0 {
        return None;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return None;
        }
    }
    if i != bytes.len() {
        return None;
    }
    t.parse::<f64>().ok()
}

// ============================================================================
// URL E HTML (finalhandler)
// ============================================================================

/// Pacchetto `encodeurl` 2.0: si codifica (con `encodeURI`) solo cio' che
/// non e' gia' valido in un URL: i caratteri fuori da
/// `[\x21\x23-\x3B\x3D\x3F-\x5F\x61-\x7A\x7C\x7E]` e un `%` non seguito da
/// due cifre esadecimali (`%zz` → `%25zz`, `100%` → `100%25`; ma `%4` a
/// fine stringa resta com'e', come nella regex originale).
pub fn encode_url(s: &str) -> String {
    let allowed = |c: char| matches!(c as u32, 0x21 | 0x23..=0x3B | 0x3D | 0x3F..=0x5F | 0x61..=0x7A | 0x7C | 0x7E);
    let is_hex = |c: Option<&char>| c.is_some_and(|x| x.is_ascii_hexdigit());
    let enc = |c: char, out: &mut String| {
        let mut buf = [0u8; 4];
        for b in c.encode_utf8(&mut buf).bytes() {
            out.push_str(&format!("%{b:02X}"));
        }
    };
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '%' {
            let n1 = chars.get(i + 1);
            let n2 = chars.get(i + 2);
            if n1.is_none() {
                out.push_str("%25");
                i += 1;
                continue;
            }
            if !is_hex(n1) {
                out.push_str("%25");
                i += 1; // il carattere dopo passa dalle regole normali
                continue;
            }
            if n2.is_some() && !is_hex(n2) {
                out.push_str("%25");
                out.push(chars[i + 1]);
                i += 2;
                continue;
            }
            out.push('%');
            i += 1;
            continue;
        }
        if allowed(c) {
            out.push(c);
        } else {
            enc(c, &mut out);
        }
        i += 1;
    }
    out
}

pub fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

// ============================================================================
// ERRORI DI SISTEMA COME NODE
// ============================================================================

/// `err.code` di Node (`ENOENT`, `EACCES`, ...) o il nome generico.
pub fn errno_code(e: &std::io::Error) -> &'static str {
    match e.raw_os_error() {
        Some(2) => "ENOENT",
        Some(13) => "EACCES",
        Some(1) => "EPERM",
        Some(17) => "EEXIST",
        Some(20) => "ENOTDIR",
        Some(21) => "EISDIR",
        Some(28) => "ENOSPC",
        Some(30) => "EROFS",
        Some(5) => "EIO",
        Some(24) => "EMFILE",
        Some(27) => "EFBIG",
        Some(122) if cfg!(target_os = "linux") => "EDQUOT",
        Some(69) if cfg!(target_os = "macos") => "EDQUOT",
        Some(39) if cfg!(target_os = "linux") => "ENOTEMPTY",
        Some(66) if cfg!(target_os = "macos") => "ENOTEMPTY",
        _ => "Error",
    }
}

fn errno_text(code: &str) -> &'static str {
    match code {
        "ENOENT" => "no such file or directory",
        "EACCES" => "permission denied",
        "EPERM" => "operation not permitted",
        "EEXIST" => "file already exists",
        "ENOTDIR" => "not a directory",
        "EISDIR" => "illegal operation on a directory",
        "ENOSPC" => "no space left on device",
        "EROFS" => "read-only file system",
        "EIO" => "i/o error",
        "EMFILE" => "too many open files",
        "EFBIG" => "file too large",
        "EDQUOT" => "disk quota exceeded",
        "ENOTEMPTY" => "directory not empty",
        _ => "unknown error",
    }
}

/// `err.message` di un errore fs di Node: `ENOENT: no such file or
/// directory, stat '/percorso'`.
/// `read`/`write` su un descrittore non hanno percorso nel messaggio.
pub fn node_fs_message(e: &std::io::Error, syscall: &str, path: &std::path::Path) -> String {
    let code = errno_code(e);
    let head = if code == "Error" { e.to_string() } else { format!("{code}: {}", errno_text(code)) };
    if syscall == "read" || syscall == "write" {
        format!("{head}, {syscall}")
    } else {
        format!("{head}, {syscall} '{}'", path.display())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha1_e_etag() {
        let h = sha1(b"abc");
        assert_eq!(b64_std_encode(&h), "qZk+NkcGgWq6PiVxeFDCbJzQ2J0=");
        // Valori di Express (dai test di gattoserver).
        assert_eq!(weak_etag(br#"{"error":"unauthorized"}"#), "W/\"18-gH7/fIZxPCVRh6TuPVNAgHt/40I\"");
        assert_eq!(weak_etag(b""), "W/\"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk\"");
        let long = vec![b'x'; 1000];
        assert_eq!(b64_std_encode(&sha1(&long)).len(), 28);
    }

    #[test]
    fn crc_e_base64() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
        assert_eq!(b64_std_encode(b"ab"), "YWI=");
        assert_eq!(b64_std_encode(b"a"), "YQ==");
    }

    #[test]
    fn numeri_js() {
        assert_eq!(js_num(1e21), "1e+21");
        assert_eq!(js_num(1e-7), "1e-7");
        assert_eq!(js_num(0.1), "0.1");
        assert_eq!(js_num(-0.0), "0");
        assert_eq!(js_num(123456789012345678901234.0), "1.2345678901234569e+23");
        assert_eq!(js_num(1.5e-6), "0.0000015");
        assert_eq!(js_num(123456789012345683968.0), "123456789012345680000");
        assert_eq!(js_num(12345678901234567168.0), "12345678901234567000");
        assert_eq!(js_num(9007199254740993.0), "9007199254740992");
        assert_eq!(js_num(-9007199254740991.0), "-9007199254740991");
        assert_eq!(to_fixed1(0.25), "0.3");
        assert_eq!(to_fixed1(0.05), "0.1"); // 0.05 e' poco sopra 0.05 in binario
        assert_eq!(to_fixed1(0.0), "0.0");
        assert_eq!(to_fixed1(200.0), "200.0");
        assert_eq!(to_fixed1(921_600.0 / 1_048_576.0), "0.9");
        assert_eq!(to_fixed1(0.15), "0.1"); // 0.1499999...
        assert_eq!(js_number(" 4 "), Some(4.0));
        assert_eq!(js_number("0x2"), Some(2.0));
        assert_eq!(js_number("1e1"), Some(10.0));
        assert_eq!(js_number("abc"), None);
        assert_eq!(js_number(""), Some(0.0));
        assert_eq!(js_number("Infinity"), Some(f64::INFINITY));
    }

    #[test]
    fn date_iso() {
        assert_eq!(iso_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_ms(1_790_000_000_123), "2026-09-21T14:13:20.123Z");
        assert_eq!(iso_day(1_790_000_000_123), "2026-09-21");
    }

    #[test]
    fn url_e_html() {
        assert_eq!(encode_url("/x y%41%zz<é"), "/x%20y%41%25zz%3C%C3%A9");
        assert_eq!(encode_url("/a%4"), "/a%4");
        assert_eq!(encode_url("/a%4x"), "/a%254x");
        assert_eq!(encode_url("/100%"), "/100%25");
        assert_eq!(encode_url("/a\\b|c{d}^`"), "/a\\b|c%7Bd%7D^%60");
        assert_eq!(escape_html("<a href='x'>&\""), "&lt;a href=&#39;x&#39;&gt;&amp;&quot;");
    }
}
