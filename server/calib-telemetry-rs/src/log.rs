//! Log su stdout/stderr come `console.log` / `console.warn` /
//! `console.error` di Node (pm2 aggiunge il timestamp). A differenza di
//! `println!` non va mai in panic se lo stdout e' chiuso.
//! (Da `gattoserver/Backend-rs/src/log.rs`, stesso autore.)

/// Come `console.log`: una riga su stdout.
#[macro_export]
macro_rules! log_info {
    ($($t:tt)*) => {{
        use ::std::io::Write as _;
        let _ = ::std::writeln!(::std::io::stdout().lock(), $($t)*);
    }};
}

/// Come `console.warn`: una riga su stderr.
#[macro_export]
macro_rules! log_warn {
    ($($t:tt)*) => {{
        use ::std::io::Write as _;
        let _ = ::std::writeln!(::std::io::stderr().lock(), $($t)*);
    }};
}

/// Come `console.error`: una riga su stderr.
#[macro_export]
macro_rules! log_error {
    ($($t:tt)*) => {{
        use ::std::io::Write as _;
        let _ = ::std::writeln!(::std::io::stderr().lock(), $($t)*);
    }};
}
