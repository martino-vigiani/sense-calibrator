//! Tracce grezze (porting di traces.js; specifica in docs/raw-traces.md): una
//! parte binaria per richiesta, controllata e aggiunta identica al file del
//! giorno UTC (`traces/YYYY-MM-DD.sctp`, 600 in una cartella 700), ogni record
//! preceduto dalla sua lunghezza u32 LE. Nessun IP, nessuna ora.
//!
//! Gli stati HTTP stanno in app.rs, le quote per IP in limits.rs. Nessun
//! messaggio d'errore riporta valori ricevuti.

use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{DirBuilderExt, FileExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use miniz_oxide::inflate::TINFLStatus;
use miniz_oxide::inflate::core::{DecompressorOxide, decompress, inflate_flags::TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF};

use crate::diag::{DAY_MS, FsError, day_start_ms};
use crate::js::{JStr, V, jstr, strict_eq};
use crate::schema::Contracts;
use crate::util::{crc32, iso_day, to_fixed1};

const PREFIX: usize = 20;
const MAGIC: &[u8; 4] = b"SCRT";
const HEADER_MIN: usize = 2;
const HEADER_MAX: usize = 16_384;
const PAYLOAD_MAX: usize = 960_000;
pub const BODY_MAX: usize = 1_000_000;
const PART_REPORTS: f64 = 12_000.0;
const IRREGULAR_MAX_LEN: usize = 128;
pub const MAX_AGE_DAYS: i64 = 365;
const WARN_RATIO: f64 = 0.8;

fn u16_at(b: &[u8], at: usize) -> usize {
    usize::from(u16::from_le_bytes([b[at], b[at + 1]]))
}

fn u32_at(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

// ============================================================================
// CONTROLLO DI UNA PARTE
// ============================================================================

struct Prefix {
    method: u8,
    header_len: usize,
    payload_len: usize,
    crc: u32,
}

/// `parsePrefix`.
fn parse_prefix(b: &[u8]) -> Result<Prefix, &'static str> {
    if b.len() < PREFIX {
        return Err("$body: shorter than the 20-byte prefix");
    }
    if &b[..4] != MAGIC {
        return Err("$body: unknown magic");
    }
    if b[4] != 1 {
        return Err("$body: unsupported container version");
    }
    let method = b[5];
    if method > 1 {
        return Err("$body: unsupported method");
    }
    let header_len = u16_at(b, 6);
    if !(HEADER_MIN..=HEADER_MAX).contains(&header_len) {
        return Err("$body: header length out of range");
    }
    let (payload_len, stored_len) = (u32_at(b, 8), u32_at(b, 12));
    if payload_len as usize > PAYLOAD_MAX {
        return Err("$body: payload length out of range");
    }
    if b.len() as u64 != (PREFIX + header_len) as u64 + u64::from(stored_len) {
        return Err("$body: length does not match the prefix");
    }
    if method == 0 && stored_len != payload_len {
        return Err("$body: stored payload length mismatch");
    }
    Ok(Prefix { method, header_len, payload_len: payload_len as usize, crc: u32_at(b, 16) })
}

/// Campo numerico dell'intestazione (lo schema garantisce che ci sia).
fn num(h: &V, key: &str) -> f64 {
    h.get(key).and_then(V::as_num).unwrap_or(f64::NAN)
}

/// `validateTraceHeader`: contratto, regole fra campi, evento v2 incorporato.
fn validate_header(contracts: &Contracts, h: &V) -> Option<JStr> {
    if let Some(e) = contracts.traces.validate(h) {
        return Some(e);
    }
    let null = |k: &str| matches!(h.get(k), Some(V::Null));
    let kind = |k: &str| h.get("kind").is_some_and(|v| v.is_str(k));
    let (part, parts, total) = (num(h, "part"), num(h, "parts"), num(h, "reportsTotal"));
    if part >= parts {
        return Some(jstr("$.part: must be below parts"));
    }
    if parts != (total / PART_REPORTS).ceil().max(1.0) {
        return Some(jstr("$.parts: must match reportsTotal"));
    }
    let expected = if part < parts - 1.0 { PART_REPORTS } else { total - PART_REPORTS * (parts - 1.0) };
    if num(h, "reports") != expected {
        return Some(jstr("$.reports: must match part and reportsTotal"));
    }
    if num(h, "pre") > total {
        return Some(jstr("$.pre: must not exceed reportsTotal"));
    }
    if null("start") == kind("quick") {
        return Some(jstr("$.start: must be set for quick only"));
    }
    if !null("notStarted") && (!kind("guided") || !null("event")) {
        return Some(jstr("$.notStarted: needs guided without an event"));
    }
    if !null("preflight") && !kind("quick") {
        return Some(jstr("$.preflight: needs quick"));
    }
    let event = h.get("event").filter(|e| !matches!(e, V::Null))?;
    if let Some(inner) = contracts.validate_event_v2(event) {
        let mut m = jstr("$.event");
        m.extend_from_slice(&inner[1.min(inner.len())..]);
        return Some(m);
    }
    if !strict_eq(event.get("type"), h.get("kind")) {
        return Some(jstr("$.event.type: must match kind"));
    }
    ["sid", "board", "fw"]
        .into_iter()
        .find(|k| !strict_eq(event.get(k), h.get(k)))
        .map(|k| jstr(&format!("$.event.{k}: must match the trace")))
}

/// `gunzipExact`: un solo membro gzip con FLG = 0 che finisce con il corpo;
/// l'uscita non supera mai `size` byte (uno in piu' per accorgersene).
fn gunzip_exact(stored: &[u8], size: usize, crc: u32) -> Option<Vec<u8>> {
    if stored.len() < 18 || stored[..4] != [0x1f, 0x8b, 8, 0] {
        return None;
    }
    let tail = stored.len() - 8;
    let mut out = vec![0u8; size + 1];
    let mut state = Box::<DecompressorOxide>::default();
    let (status, consumed, written) = decompress(&mut state, &stored[10..], &mut out, 0, TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF);
    if status != TINFLStatus::Done || 10 + consumed != tail || written != size {
        return None;
    }
    if u32_at(stored, tail) != crc || u32_at(stored, tail + 4) as usize != size {
        return None;
    }
    out.truncate(size);
    Some(out)
}

/// `irregularFits`: le voci irregolari riempiono esattamente la coda.
fn irregular_fits(p: &[u8], mut at: usize, count: usize) -> bool {
    for _ in 0..count {
        if at + 12 > p.len() {
            return false;
        }
        let len = usize::from(p[at + 9]);
        if len > IRREGULAR_MAX_LEN || u16_at(p, at + 10) != 0 {
            return false;
        }
        at += 12 + len;
    }
    at == p.len()
}

/// `validateTracePart`: None se la parte e' valida, altrimenti il primo errore.
pub fn validate_part(contracts: &Contracts, body: &[u8]) -> Option<JStr> {
    let p = match parse_prefix(body) {
        Ok(p) => p,
        Err(e) => return Some(jstr(e)),
    };
    let header_end = PREFIX + p.header_len;
    let Some(header) = std::str::from_utf8(&body[PREFIX..header_end]).ok().and_then(|t| crate::js::parse_str(t).ok()) else {
        return Some(jstr("$: header is not valid UTF-8 JSON"));
    };
    if let Some(e) = validate_header(contracts, &header) {
        return Some(e);
    }
    // Lo schema limita tutti e quattro i conteggi: nessun overflow.
    let n = |k: &str| num(&header, k) as usize;
    let fixed = n("reports") * (n("rowLen") + 8) + 16 * n("markers");
    let irregular = n("irregular");
    if p.payload_len < fixed + 12 * irregular || p.payload_len > fixed + (12 + IRREGULAR_MAX_LEN) * irregular {
        return Some(jstr("$payload: length does not match the header"));
    }
    let stored = &body[header_end..];
    let inflated;
    let payload = if p.method == 0 {
        stored
    } else {
        match gunzip_exact(stored, p.payload_len, p.crc) {
            Some(v) => {
                inflated = v;
                &inflated[..]
            }
            None => return Some(jstr("$payload: does not decompress to its declared length")),
        }
    };
    if crc32(payload) != p.crc {
        return Some(jstr("$payload: checksum mismatch"));
    }
    if !irregular_fits(payload, fixed, irregular) {
        return Some(jstr("$payload: malformed irregular reports"));
    }
    None
}

// ============================================================================
// ARCHIVIO
// ============================================================================

/// `fileDay`: inizio del giorno (ms UTC) dal nome, None se non e' nostro.
fn file_day(name: &str) -> Option<i64> {
    let day = name.strip_suffix(".sctp")?;
    let b = day.as_bytes();
    if b.len() != 10 || !b.iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() }) {
        return None;
    }
    let n = |r: std::ops::Range<usize>| day[r].parse::<i64>().ok();
    let (y, m, d) = (n(0..4)?, n(5..7)?, n(8..10)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // days_from_civil (Howard Hinnant); un 30 febbraio non torna uguale.
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let ms = (era * 146_097 + doe - 719_468) * DAY_MS;
    (iso_day(ms) == day).then_some(ms)
}

const HEAD: usize = 4 + PREFIX;
const WINDOW: usize = 64 * 1024;

/// `recordLength`: lunghezza del record che inizia in `b`, 0 se non lo e'.
fn record_length(b: &[u8]) -> u64 {
    let len = u32_at(b, 0) as usize;
    if len > BODY_MAX || &b[4..8] != MAGIC || b[8] != 1 {
        return 0;
    }
    let header_len = u16_at(b, 10);
    if !(HEADER_MIN..=HEADER_MAX).contains(&header_len) {
        return 0;
    }
    if (PREFIX + header_len) as u64 + u64::from(u32_at(b, 16)) == len as u64 { 4 + len as u64 } else { 0 }
}

/// Legge fino a riempire `buf` o alla fine del file.
fn read_at(f: &File, buf: &mut [u8], pos: u64) -> std::io::Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match f.read_at(&mut buf[n..], pos + n as u64) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(n)
}

/// Primo record intero da `from` in poi.
fn search(f: &File, size: u64, from: u64) -> std::io::Result<Option<u64>> {
    let mut window = vec![0u8; WINDOW];
    let mut pos = from;
    while pos + HEAD as u64 <= size {
        let n = read_at(f, &mut window, pos)?;
        if n < HEAD {
            return Ok(None);
        }
        for i in 0..=n - HEAD {
            if &window[i + 4..i + 8] == MAGIC {
                let len = record_length(&window[i..]);
                if len > 0 && pos + i as u64 + len <= size {
                    return Ok(Some(pos + i as u64));
                }
            }
        }
        pos += (n - HEAD + 1) as u64;
    }
    Ok(None)
}

/// `walkRecords`: fine dell'ultimo record intero e quanti sono. Un pezzo
/// rovinato in mezzo si salta; cio' che sta oltre la fine e' una scrittura
/// interrotta.
fn walk_records(f: &File, size: u64) -> std::io::Result<(u64, f64)> {
    let mut head = [0u8; HEAD];
    let (mut at, mut end, mut count) = (0u64, 0u64, 0.0);
    while at < size {
        let mut len = 0;
        if at + HEAD as u64 <= size && read_at(f, &mut head, at)? == HEAD {
            len = record_length(&head);
        }
        if len > 0 && at + len <= size {
            at += len;
            end = at;
            count += 1.0;
        } else {
            match search(f, size, at + 1)? {
                Some(next) => at = next,
                None => break,
            }
        }
    }
    Ok((end, count))
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Full {
    /// Tetto della cartella (o disco pieno): si libera solo con la pulizia.
    Folder,
    /// Quota di tutti per oggi (UTC).
    Daily,
}

pub struct Caps {
    pub dir_limit: f64,
    pub daily_limit: f64,
}

/// Totali in memoria di `createTraceStore`. Del file di oggi si ricorda la
/// dimensione: se su disco e' diversa si rilegge e si toglie la coda spezzata.
#[derive(Default)]
pub struct Store {
    pub bytes: f64,
    pub files: f64,
    day: i64,
    pub day_bytes: f64,
    pub day_parts: f64,
    warned: bool,
}

fn cleanup_error(e: impl Into<FsError>) {
    let FsError(code) = e.into();
    crate::log_error!("[calib-telemetry] traces cleanup error: {code}");
}

/// Secondi alla mezzanotte UTC.
pub fn seconds_to_midnight(now: i64) -> f64 {
    (((day_start_ms(now) + DAY_MS - now) as f64) / 1000.0).ceil().max(1.0)
}

impl Store {
    pub fn roll(&mut self, now: i64) {
        let day = day_start_ms(now);
        if day != self.day {
            self.day = day;
            self.day_bytes = 0.0;
            self.day_parts = 0.0;
        }
    }

    fn today(&self, dir: &Path) -> PathBuf {
        dir.join(format!("{}.sctp", iso_day(self.day)))
    }

    fn set_today(&mut self, size: f64, parts: f64) {
        if self.day_bytes == 0.0 && size > 0.0 {
            self.files += 1.0;
        }
        if self.day_bytes > 0.0 && size == 0.0 {
            self.files = (self.files - 1.0).max(0.0);
        }
        self.bytes = (self.bytes + size - self.day_bytes).max(0.0);
        self.day_bytes = size;
        self.day_parts = parts;
    }

    fn sync(&mut self, dir: &Path, now: i64) -> Result<(), FsError> {
        self.roll(now);
        let path = self.today(dir);
        let f = match fs::metadata(&path) {
            Ok(m) if m.len() as f64 == self.day_bytes => return Ok(()),
            Ok(_) => OpenOptions::new().read(true).write(true).open(&path),
            Err(e) => Err(e),
        };
        let f = match f {
            Ok(f) => f,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                self.set_today(0.0, 0.0);
                return Ok(());
            }
            Err(e) => return Err(e.into()),
        };
        let size = f.metadata()?.len();
        let (end, count) = walk_records(&f, size)?;
        if end < size {
            f.set_len(end)?;
            crate::log_warn!("[calib-telemetry] removed a torn trace record ({} bytes)", size - end);
        }
        self.set_today(end as f64, count);
        Ok(())
    }

    fn warn(&mut self, caps: &Caps) {
        let high = self.bytes >= caps.dir_limit * WARN_RATIO;
        if high && !self.warned {
            crate::log_warn!(
                "[calib-telemetry] trace store above {}% of its cap: {} of {} MB",
                crate::util::js_num(WARN_RATIO * 100.0),
                to_fixed1(self.bytes / 1e6),
                to_fixed1(caps.dir_limit / 1e6)
            );
        }
        self.warned = high;
    }

    /// C'e' posto per altri `bytes` byte?
    pub fn capacity(&mut self, caps: &Caps, now: i64, bytes: f64) -> Option<Full> {
        self.roll(now);
        if self.bytes + bytes > caps.dir_limit {
            Some(Full::Folder)
        } else if self.day_bytes + bytes > caps.daily_limit {
            Some(Full::Daily)
        } else {
            None
        }
    }

    /// Aggiunge una parte. Nessun `await`: due richieste insieme non possono
    /// superare il tetto ne' mescolare i byte.
    pub fn append(&mut self, dir: &Path, caps: &Caps, body: &[u8], now: i64) -> Result<Option<Full>, FsError> {
        self.sync(dir, now)?;
        let len = 4 + body.len();
        if let Some(full) = self.capacity(caps, now, len as f64) {
            return Ok(Some(full));
        }
        DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        let mut f = OpenOptions::new().append(true).create(true).mode(0o600).open(self.today(dir))?;
        f.set_permissions(fs::Permissions::from_mode(0o600))?;
        let prefix = (body.len() as u32).to_le_bytes();
        if let Err(e) = f.write_all(&prefix).and_then(|()| f.write_all(body)) {
            // Scrittura a meta': si torna com'era; se non riesce, `sync` se ne
            // accorge alla prossima parte.
            let _ = f.set_len(self.day_bytes as u64);
            return Err(e.into());
        }
        self.set_today(self.day_bytes + len as f64, self.day_parts + 1.0);
        self.warn(caps);
        Ok(None)
    }

    /// `cleanup`: file dei giorni oltre 365 (dal nome) e totali. Un file che non
    /// si cancella non ferma gli altri e continua a contare.
    fn scan(&mut self, dir: &Path, caps: &Caps, now: i64) -> Result<u64, FsError> {
        let mut names = Vec::new();
        match fs::read_dir(dir) {
            Ok(entries) => {
                for e in entries {
                    if let Some(name) = e?.file_name().to_str() {
                        names.push(name.to_string());
                    }
                }
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        names.sort();
        let today = day_start_ms(now);
        let (mut removed, mut bytes, mut files) = (0u64, 0.0, 0.0);
        for name in &names {
            let Some(day) = file_day(name) else { continue };
            let path = dir.join(name);
            let meta = match fs::symlink_metadata(&path) {
                Ok(m) => m,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(e) => {
                    cleanup_error(e);
                    continue;
                }
            };
            if !meta.is_file() {
                continue;
            }
            if today - day >= MAX_AGE_DAYS * DAY_MS {
                match fs::remove_file(&path) {
                    Ok(()) => {
                        removed += 1;
                        continue;
                    }
                    Err(e) if e.kind() == ErrorKind::NotFound => continue,
                    // Resta sul disco, quindi resta nei totali: si riprova domani.
                    Err(e) => cleanup_error(e),
                }
            }
            if day == today {
                continue; // oggi lo conta `sync`
            }
            bytes += meta.len() as f64;
            if meta.len() > 0 {
                files += 1.0;
            }
        }
        *self = Store { bytes, files, day: today, day_bytes: 0.0, day_parts: 0.0, warned: self.warned };
        if removed > 0 {
            crate::log_info!("[calib-telemetry] removed {removed} trace file(s) older than {MAX_AGE_DAYS} days");
        }
        self.sync(dir, now)?;
        self.warn(caps);
        Ok(removed)
    }

    /// `cleanupTraces`.
    pub fn cleanup(&mut self, dir: &Path, caps: &Caps, now: i64) -> u64 {
        match self.scan(dir, caps, now) {
            Ok(n) => n,
            Err(e) => {
                cleanup_error(e);
                0
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nomi_dei_file() {
        assert_eq!(file_day("1970-01-02.sctp"), Some(DAY_MS));
        assert_eq!(file_day("2028-02-29.sctp").map(iso_day).as_deref(), Some("2028-02-29"));
        for bad in ["2027-02-29.sctp", "2027-02-30.sctp", "2027-13-01.sctp", "2027-00-01.sctp", "2027-1-01.sctp", "2027-01-01", "2027-01-01.sctp.bak", "..-..-...sctp", "é027-01-0.sctp"] {
            assert_eq!(file_day(bad), None, "{bad}");
        }
    }
}
