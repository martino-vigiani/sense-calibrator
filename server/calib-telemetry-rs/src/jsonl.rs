//! Un file JSONL (sessions.jsonl o events-v2.jsonl) con lo stato in memoria
//! che in Node si ricalcolava a ogni richiesta:
//!
//! - **append**: server.js fa `statSync` + `mkdirSync` + `appendFileSync`
//!   (open, write, close) a ogni riga. Qui il file resta aperto in append; a
//!   ogni richiesta resta solo lo `stat` del percorso (serve comunque per il
//!   tetto dei 50 MB) e il descrittore si riapre — con `mkdir` come in Node —
//!   appena il percorso non e' piu' lo stesso file: rimosso, ruotato,
//!   sostituito, o con permessi/proprietario cambiati (ctime diverso). Cosi'
//!   una rotazione esterna fa nascere un file nuovo come con il JS, e un file
//!   reso non scrivibile da' lo stesso 500.
//! - **/health**: `countLines` rileggeva tutto il file a ogni chiamata. Qui il
//!   conteggio si tiene in memoria con l'identita' del file (dispositivo,
//!   inode, dimensione, mtime e ctime al nanosecondo): finche' lo `stat`
//!   coincide la risposta e' quella in memoria, le nostre righe la aggiornano,
//!   qualunque modifica esterna (ctime cambia sempre) fa ricontare da capo.
//!   Stessa risposta di Node, senza rileggere i file.

use std::fs::{File, Metadata, OpenOptions};
use std::io::{BufRead, BufReader, ErrorKind, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use crate::util::node_fs_message;

/// Identita' di un file a un certo istante (cambia a ogni scrittura, chmod,
/// chown, rename sopra il percorso).
#[derive(Clone, Copy, PartialEq, Debug)]
struct Ident {
    dev: u64,
    ino: u64,
    size: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
}

impl Ident {
    fn of(m: &Metadata) -> Ident {
        Ident {
            dev: m.dev(),
            ino: m.ino(),
            size: m.size(),
            mtime: (m.mtime(), m.mtime_nsec()),
            ctime: (m.ctime(), m.ctime_nsec()),
        }
    }
}

struct Count {
    at: Ident,
    lines: f64,
    /// Il file finisce con '\n' (o e' vuoto): una nostra riga ne aggiunge una.
    ends_nl: bool,
}

pub struct Jsonl {
    path: PathBuf,
    /// Descrittore in append e l'identita' del file che rappresenta.
    file: Option<(File, Ident)>,
    count: Option<Count>,
}

/// Esito dello `stat` del percorso prima di scrivere (`fs.statSync`).
pub type Stat = Option<Metadata>;

impl Jsonl {
    pub fn new(path: PathBuf) -> Jsonl {
        Jsonl { path, file: None, count: None }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// `fs.statSync(path)`: Ok(None) se non esiste.
    pub fn stat(&self) -> std::io::Result<Stat> {
        match std::fs::metadata(&self.path) {
            Ok(m) => Ok(Some(m)),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Appende `line` + '\n' con una sola write (O_APPEND). `pre` e' lo stat
    /// appena fatto per il controllo della dimensione. Errore = messaggio
    /// come `e.message` di Node.
    pub fn append(&mut self, pre: &Stat, line: &str) -> Result<(), String> {
        let pre_id = pre.as_ref().map(Ident::of);
        let same = matches!((&self.file, pre_id), (Some((_, a)), Some(b)) if *a == b);
        if !same {
            self.file = None;
            let dir = crate::config::dirname(&self.path.to_string_lossy());
            std::fs::DirBuilder::new().recursive(true).create(&dir).map_err(|e| node_fs_message(&e, "mkdir", Path::new(&dir)))?;
            let f = OpenOptions::new().append(true).create(true).open(&self.path).map_err(|e| node_fs_message(&e, "open", &self.path))?;
            let id = f.metadata().map(|m| Ident::of(&m)).map_err(|e| node_fs_message(&e, "open", &self.path))?;
            self.file = Some((f, id));
        }
        let mut buf = Vec::with_capacity(line.len() + 1);
        buf.extend_from_slice(line.as_bytes());
        buf.push(b'\n');
        let Some((f, before)) = self.file.as_mut() else { return Err("Error, write".into()) };
        let before = *before;
        if let Err(e) = f.write_all(&buf) {
            // Miglioria rispetto a Node: una write rimasta a meta' (disco
            // pieno) non lascia una riga spezzata che rovinerebbe la riga
            // successiva; si torna alla dimensione di prima.
            let _ = f.set_len(before.size);
            self.file = None;
            self.count = None;
            return Err(node_fs_message(&e, "write", &self.path));
        }
        let after = match f.metadata() {
            Ok(m) => Ident::of(&m),
            Err(_) => {
                self.file = None;
                self.count = None;
                return Ok(());
            }
        };
        if let Some((_, id)) = self.file.as_mut() {
            *id = after;
        }
        // Il conteggio resta valido solo se descriveva proprio il file prima
        // della nostra riga.
        match &mut self.count {
            Some(c) if c.at == before && c.ends_nl => {
                c.at = after;
                c.lines += 1.0;
            }
            _ => self.count = None,
        }
        Ok(())
    }

    /// Righe non vuote (dopo `trim()` di JS), come `countLines` di server.js.
    pub fn lines(&mut self) -> f64 {
        let m = match self.stat() {
            Ok(Some(m)) => m,
            Ok(None) => return 0.0,
            Err(e) => {
                // Node fallisce nella lettura: stesso log, stesso 0.
                crate::log_error!("[calib-telemetry] health read error: {}", node_fs_message(&e, "open", &self.path));
                return 0.0;
            }
        };
        let id = Ident::of(&m);
        if let Some(c) = &self.count
            && c.at == id
        {
            return c.lines;
        }
        self.count = None;
        match count_lines(&self.path) {
            Ok((lines, ends_nl)) => {
                // Se il file e' cambiato durante la lettura, al prossimo stat
                // l'identita' non coincide e si riconta.
                self.count = Some(Count { at: id, lines, ends_nl });
                lines
            }
            Err(msg) => {
                crate::log_error!("[calib-telemetry] health read error: {msg}");
                0.0
            }
        }
    }
}

/// Conta le righe non vuote; dice anche se il file finisce con '\n'.
fn count_lines(path: &Path) -> Result<(f64, bool), String> {
    let f = File::open(path).map_err(|e| node_fs_message(&e, "open", path))?;
    let mut n = 0.0;
    let mut ends_nl = true;
    let mut r = BufReader::with_capacity(64 * 1024, f);
    let mut line = Vec::new();
    loop {
        line.clear();
        match r.read_until(b'\n', &mut line) {
            Ok(0) => break,
            Ok(_) => {
                ends_nl = line.last() == Some(&b'\n');
                if ends_nl {
                    line.pop();
                }
                // Le righe JSONL sono ASCII: la decodifica serve solo agli
                // spazi Unicode che `trim()` toglie.
                let blank = if line.is_ascii() {
                    line.iter().all(|b| matches!(b, b' ' | b'\t' | b'\r' | 0x0B | 0x0C))
                } else {
                    String::from_utf8_lossy(&line).chars().all(crate::util::is_js_whitespace)
                };
                if !blank {
                    n += 1.0;
                }
            }
            Err(e) => return Err(node_fs_message(&e, "read", path)),
        }
    }
    Ok((n, ends_nl))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("calib-rs-jsonl-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        p
    }

    fn add(j: &mut Jsonl, l: &str) {
        let st = j.stat().unwrap();
        j.append(&st, l).unwrap();
    }

    #[test]
    fn conteggio_in_memoria_e_modifiche_esterne() {
        let d = dir("conta");
        let p = d.join("sub/x.jsonl");
        let mut j = Jsonl::new(p.clone());
        assert_eq!(j.lines(), 0.0);
        add(&mut j, "{\"a\":1}"); // crea anche la cartella
        add(&mut j, "{\"a\":2}");
        assert_eq!(j.lines(), 2.0);
        add(&mut j, "{\"a\":3}");
        assert!(j.count.is_some());
        assert_eq!(j.lines(), 3.0);
        // scrittura esterna senza a capo finale: si riconta
        std::fs::OpenOptions::new().append(true).open(&p).unwrap().write_all(b"   \n{\"b\":1}").unwrap();
        assert_eq!(j.lines(), 4.0);
        // la nostra riga si attacca a quella senza a capo finale:
        // `{"b":1}{"a":4}` e' una riga sola, il conteggio resta 4
        add(&mut j, "{\"a\":4}");
        assert_eq!(j.lines(), 4.0);
        // rotazione: il percorso diventa un file nuovo, il JS lo ricrea
        std::fs::rename(&p, d.join("ruotato")).unwrap();
        assert_eq!(j.lines(), 0.0);
        add(&mut j, "{\"a\":5}");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "{\"a\":5}\n");
        assert_eq!(std::fs::read_to_string(d.join("ruotato")).unwrap().lines().count(), 5);
        assert_eq!(j.lines(), 1.0);
        // cancellazione
        std::fs::remove_file(&p).unwrap();
        add(&mut j, "{\"a\":6}");
        assert_eq!(j.lines(), 1.0);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn permessi_cambiati_riaprono_come_node() {
        use std::os::unix::fs::PermissionsExt;
        let d = dir("perm");
        let p = d.join("x.jsonl");
        let mut j = Jsonl::new(p.clone());
        add(&mut j, "{}");
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o444)).unwrap();
        let st = j.stat().unwrap();
        let r = j.append(&st, "{}");
        // da root (CI in container) il permesso non conta: si salta il controllo
        if unsafe_is_root() {
            return;
        }
        assert!(r.unwrap_err().starts_with("EACCES: permission denied, open"));
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o644)).unwrap();
        let _ = std::fs::remove_dir_all(&d);
    }

    fn unsafe_is_root() -> bool {
        std::env::var("USER").is_ok_and(|u| u == "root")
    }
}
