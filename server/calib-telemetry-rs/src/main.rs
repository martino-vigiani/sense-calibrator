//! calib-telemetry in Rust: drop-in per `server/calib-telemetry/server.js`.
//!
//! Avvio: configurazione dall'ambiente → contratti compilati → pulizia dei
//! report diagnostici (come al `require` del server) → ascolto su
//! HOST:PORT → attesa di SIGTERM/SIGINT → chiusura pulita.

mod app;
mod body;
mod config;
mod diag;
mod http;
mod ip;
mod js;
mod jsonl;
mod limits;
mod log;
mod schema;
mod serve;
mod traces;
mod util;
mod v1;

#[cfg(test)]
mod tests;

use std::rc::Rc;
use std::time::Duration;

use tokio::sync::watch;

use crate::app::App;
use crate::config::Config;
use crate::schema::Contracts;

fn main() {
    let cfg = match Config::from_env() {
        Ok(c) => c,
        Err(e) => {
            log_error!("[calib-telemetry] {e}");
            std::process::exit(1);
        }
    };
    // Il contratto incorporato si compila subito: una parola chiave non
    // gestita ferma l'avvio invece di far passare eventi senza controlli.
    let contracts = match Contracts::load() {
        Ok(c) => c,
        Err(e) => {
            log_error!("[calib-telemetry] contratto non utilizzabile: {e}");
            std::process::exit(1);
        }
    };
    let rt = match tokio::runtime::Builder::new_current_thread().enable_all().max_blocking_threads(1).build() {
        Ok(rt) => rt,
        Err(e) => {
            log_error!("[calib-telemetry] runtime non avviato: {e}");
            std::process::exit(1);
        }
    };
    let local = tokio::task::LocalSet::new();
    let code = local.block_on(&rt, run(cfg, contracts));
    std::process::exit(code);
}

async fn run(cfg: Config, contracts: Contracts) -> i32 {
    let app = Rc::new(App::new(cfg, contracts));
    app.cleanup_diagnostics(util::now_ms());
    app.cleanup_traces(util::now_ms());

    let listener = match serve::bind(&app.cfg.host, app.cfg.port).await {
        Ok(l) => l,
        Err(e) => {
            log_error!("Error: listen {e} {}:{}", app.cfg.host, app.cfg.port);
            return 1;
        }
    };
    log_info!("calib-telemetry running on port {} — data: {}", app.cfg.port_text, app.cfg.data_path.display());
    app::start_daily_cleanup(&app);

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let server = tokio::task::spawn_local(serve::run(listener, app.clone(), shutdown_rx));
    // Come Node (nessun gestore di segnali in server.js): nessuna riga di log.
    let _signal = wait_for_signal().await;
    let _ = shutdown_tx.send(true);
    // pm2 aspetta 1,6 s prima del SIGKILL: le richieste in corso sono brevi.
    match tokio::time::timeout(Duration::from_millis(1500), server).await {
        Ok(_) => 0,
        Err(_) => 0,
    }
}

/// Attende SIGTERM (pm2 reload/stop) o SIGINT e ne restituisce il nome.
async fn wait_for_signal() -> &'static str {
    use tokio::signal::unix::{SignalKind, signal};
    let (Ok(mut term), Ok(mut int)) = (signal(SignalKind::terminate()), signal(SignalKind::interrupt())) else {
        log_error!("[calib-telemetry] impossibile registrare i gestori di segnale");
        std::future::pending::<()>().await;
        return "SIGTERM";
    };
    tokio::select! {
        _ = term.recv() => "SIGTERM",
        _ = int.recv() => "SIGINT",
    }
}
