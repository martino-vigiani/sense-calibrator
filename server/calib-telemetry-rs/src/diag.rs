//! Report diagnostici su disco (diagnostics.js + i pezzi di server.js che
//! li riguardano): un file `SC-XXXXXXXX.json` per report, 600, in una
//! cartella 700, mtime e atime alla mezzanotte UTC del giorno di ricezione,
//! mai sovrascritto; totali della cartella in memoria; pulizia a 180 giorni.

use std::fs::{self, DirBuilder, FileTimes, OpenOptions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::util::{random_bytes, to_fixed1};

pub const DAY_MS: i64 = 24 * 60 * 60 * 1000;
pub const DIAG_WARN_RATIO: f64 = 0.8;
pub const DIAG_MAX_AGE_DAYS: i64 = 180;
const BASE32: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

pub fn day_start_ms(ms: i64) -> i64 {
    ms.div_euclid(DAY_MS) * DAY_MS
}

/// `FILE_RE`: `^SC-[A-Z2-7]{8}\.json$`.
fn is_report_name(name: &str) -> bool {
    let b = name.as_bytes();
    b.len() == 16 && b.starts_with(b"SC-") && b.ends_with(b".json") && b[3..11].iter().all(|c| BASE32.contains(c))
}

/// 40 bit casuali → `SC-` + 8 caratteri base32 (RFC 4648, senza padding).
pub fn new_code() -> Option<String> {
    let bytes = random_bytes(5)?;
    let bits = bytes.iter().fold(0u64, |acc, &b| (acc << 8) | u64::from(b));
    let mut out = String::from("SC-");
    for i in (0..8).rev() {
        out.push(BASE32[((bits >> (i * 5)) & 31) as usize] as char);
    }
    Some(out)
}

/// Errore di un'operazione su disco: `e.code || e.name` per il log.
pub struct FsError(pub &'static str);

impl From<std::io::Error> for FsError {
    fn from(e: std::io::Error) -> FsError {
        FsError(crate::util::errno_code(&e))
    }
}

/// `ensureDir`: crea (anche i genitori, 700 meno umask) e porta a 700.
fn ensure_dir(dir: &Path) -> Result<(), FsError> {
    DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

/// `saveReport`: scrive il record con un codice nuovo; `create_new` non
/// sovrascrive mai (su collisione si riprova, 5 volte). Se non si riesce a
/// togliere l'ora dal mtime il file non resta.
pub fn save_report(dir: &Path, body: &[u8], now_ms: i64) -> Result<String, FsError> {
    ensure_dir(dir)?;
    let midnight = UNIX_EPOCH + Duration::from_millis(day_start_ms(now_ms).max(0) as u64);
    for _ in 0..5 {
        let Some(code) = new_code() else { return Err(FsError("Error")) };
        let file = dir.join(format!("{code}.json"));
        let mut f = match OpenOptions::new().write(true).create_new(true).mode(0o600).open(&file) {
            Ok(f) => f,
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        };
        // writeFileSync scrive tutto o lancia (il file parziale resta, come in Node).
        f.write_all(body)?;
        if let Err(e) = f.set_times(FileTimes::new().set_accessed(midnight).set_modified(midnight)) {
            drop(f);
            let _ = fs::remove_file(&file);
            return Err(e.into());
        }
        return Ok(code);
    }
    Err(FsError("Error")) // 'could not allocate a report code'
}

#[derive(Default, Debug, PartialEq)]
pub struct Scan {
    pub removed: u64,
    pub bytes: f64,
    pub count: f64,
    pub day_count: f64,
    pub day_bytes: f64,
}

/// `stat.mtimeMs` di Node: secondi*1e3 + nanosecondi/1e6, come double.
fn mtime_ms(t: SystemTime) -> f64 {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_secs() as f64 * 1e3 + f64::from(d.subsec_nanos()) / 1e6,
        Err(e) => -(e.duration().as_secs_f64() * 1e3),
    }
}

/// `scanReports`: cancella i report piu' vecchi di `max_age_days` (mtime) e
/// conta quelli che restano, in totale e ricevuti oggi (UTC). Tocca solo i
/// file con il nome dei codici; segue i link come `statSync`. Un errore che
/// non sia ENOENT interrompe la passata (i file gia' tolti restano tolti).
pub fn scan_reports(dir: &Path, max_age_days: i64, now: i64) -> Result<Scan, FsError> {
    let mut out = Scan::default();
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e.into()),
    };
    let today = day_start_ms(now) as f64;
    let max_age = (max_age_days * DAY_MS) as f64;
    // readdirSync di Node (libuv scandir) restituisce i nomi ordinati per
    // byte: conta quando un errore interrompe la passata a meta'.
    let mut names = Vec::new();
    for entry in entries {
        if let Some(name) = entry?.file_name().to_str() {
            names.push(name.to_string());
        }
    }
    names.sort();
    for name in &names {
        if !is_report_name(name) {
            continue;
        }
        let file = dir.join(name);
        let meta = match fs::metadata(&file) {
            Ok(m) => m,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        let mtime = meta.modified().map(mtime_ms).unwrap_or(0.0);
        if now as f64 - mtime > max_age {
            match fs::remove_file(&file) {
                Ok(()) => out.removed += 1,
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
            continue;
        }
        let size = meta.len() as f64;
        out.bytes += size;
        out.count += 1.0;
        if mtime >= today {
            out.day_bytes += size;
            out.day_count += 1.0;
        }
    }
    Ok(out)
}

/// Totali della cartella in memoria (`diagStore`).
#[derive(Default)]
pub struct Store {
    pub bytes: f64,
    pub count: f64,
    pub day: i64,
    pub day_count: f64,
    pub day_bytes: f64,
    pub warned: bool,
}

/// Limiti della cartella (variabili d'ambiente, `Number(x) || default`).
pub struct Caps {
    pub dir_limit: f64,
    pub max_files: f64,
    pub daily_max_reports: f64,
    pub daily_max_bytes: f64,
}

impl Store {
    pub fn roll_day(&mut self, now: i64) {
        let day = day_start_ms(now);
        if day != self.day {
            self.day = day;
            self.day_count = 0.0;
            self.day_bytes = 0.0;
        }
    }

    /// `warnDiagUsage`: una riga di log quando si passa l'80% del tetto (file
    /// o byte), di nuovo solo dopo essere scesi sotto.
    pub fn warn_usage(&mut self, caps: &Caps) {
        let high = self.bytes >= caps.dir_limit * DIAG_WARN_RATIO || self.count >= caps.max_files * DIAG_WARN_RATIO;
        if high && !self.warned {
            let mb = |n: f64| to_fixed1(n / (1024.0 * 1024.0));
            crate::log_warn!(
                "[calib-telemetry] diagnostics store above {}% of its cap: {} of {} MB, {} of {} files",
                crate::util::js_num(DIAG_WARN_RATIO * 100.0),
                mb(self.bytes),
                mb(caps.dir_limit),
                crate::util::js_num(self.count),
                crate::util::js_num(caps.max_files)
            );
        }
        self.warned = high;
    }

    /// `cleanupDiagnostics`: pulizia + ricalcolo dei totali. Ritorna quanti
    /// report ha cancellato.
    pub fn cleanup(&mut self, dir: &Path, caps: &Caps, now: i64) -> u64 {
        match scan_reports(dir, DIAG_MAX_AGE_DAYS, now) {
            Ok(scan) => {
                if scan.removed > 0 {
                    crate::log_info!(
                        "[calib-telemetry] removed {} diagnostic report(s) older than {} days",
                        scan.removed,
                        DIAG_MAX_AGE_DAYS
                    );
                }
                self.bytes = scan.bytes;
                self.count = scan.count;
                self.day = day_start_ms(now);
                self.day_count = scan.day_count;
                self.day_bytes = scan.day_bytes;
                self.warn_usage(caps);
                scan.removed
            }
            Err(FsError(code)) => {
                crate::log_error!("[calib-telemetry] diagnostics cleanup error: {code}");
                0
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codici_base32() {
        let mut seen = std::collections::HashSet::new();
        for _ in 0..2000 {
            let c = new_code().unwrap();
            assert!(is_report_name(&format!("{c}.json")), "{c}");
            seen.insert(c);
        }
        assert_eq!(seen.len(), 2000);
        assert!(!is_report_name("SC-AAAAAAA1.json"));
        assert!(!is_report_name("SC-AAAAAAAA.json.bak"));
        assert!(!is_report_name("notes.txt"));
    }
}
