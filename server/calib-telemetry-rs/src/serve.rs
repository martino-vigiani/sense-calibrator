//! Server HTTP/1.1 sopra hyper 1 senza hyper-util: adattatore I/O
//! tokio <-> hyper, timer, accept loop con limite di connessioni, timeout
//! contro slowloris e chiusura pulita. Da
//! `gattoserver/Backend-rs/src/http/serve.rs` (stesso autore), con il
//! gestore delle richieste fissato su questa App.

use std::convert::Infallible;
use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::rc::Rc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use hyper::body::Incoming;
use hyper::rt::{Read, ReadBufCursor, Sleep, Timer, Write};
use hyper::server::conn::http1;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Semaphore, watch};

use crate::app::{App, dispatch};
use crate::http::{OutBody, Req, Source, finalize};

/// Connessioni contemporanee massime: oltre, le nuove aspettano nel backlog.
pub const MAX_CONNECTIONS: usize = 1024;
/// Tempo massimo per ricevere gli header (vale anche per il keep-alive inattivo).
pub const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);

pub struct Io<T>(pub T);

impl<T: AsyncRead + Unpin> Read for Io<T> {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, mut buf: ReadBufCursor<'_>) -> Poll<io::Result<()>> {
        // SAFETY: `ReadBuf::uninit` vede la parte non inizializzata del
        // buffer di hyper; tokio scrive solo dentro e riporta in `filled`
        // quanti byte ha inizializzato, e `advance(n)` dichiara a hyper
        // esattamente quei byte.
        let n = unsafe {
            let mut tbuf = tokio::io::ReadBuf::uninit(buf.as_mut());
            match Pin::new(&mut self.get_mut().0).poll_read(cx, &mut tbuf) {
                Poll::Ready(Ok(())) => tbuf.filled().len(),
                other => return other,
            }
        };
        // SAFETY: vedi sopra, `n` byte sono stati scritti da tokio.
        unsafe { buf.advance(n) };
        Poll::Ready(Ok(()))
    }
}

impl<T: AsyncWrite + Unpin> Write for Io<T> {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().0).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().0).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().0).poll_shutdown(cx)
    }

    fn is_write_vectored(&self) -> bool {
        self.0.is_write_vectored()
    }

    fn poll_write_vectored(self: Pin<&mut Self>, cx: &mut Context<'_>, bufs: &[io::IoSlice<'_>]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().0).poll_write_vectored(cx, bufs)
    }
}

#[derive(Clone, Copy)]
pub struct TokioTimer;

struct TokioSleep(Pin<Box<tokio::time::Sleep>>);

impl Future for TokioSleep {
    type Output = ();
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        self.0.as_mut().poll(cx)
    }
}

impl Sleep for TokioSleep {}

impl Timer for TokioTimer {
    fn sleep(&self, d: Duration) -> Pin<Box<dyn Sleep>> {
        Box::pin(TokioSleep(Box::pin(tokio::time::sleep(d))))
    }

    fn sleep_until(&self, deadline: Instant) -> Pin<Box<dyn Sleep>> {
        Box::pin(TokioSleep(Box::pin(tokio::time::sleep_until(deadline.into()))))
    }

    fn reset(&self, sleep: &mut Pin<Box<dyn Sleep>>, new_deadline: Instant) {
        *sleep = self.sleep_until(new_deadline);
    }
}

/// Metodi che il parser HTTP di Node accetta (http.METHODS, CONNECT a parte).
const NODE_METHODS: &[&str] = &[
    "ACL", "BIND", "CHECKOUT", "COPY", "DELETE", "GET", "HEAD", "LINK", "LOCK", "M-SEARCH", "MERGE",
    "MKACTIVITY", "MKCALENDAR", "MKCOL", "MOVE", "NOTIFY", "OPTIONS", "PATCH", "POST", "PROPFIND",
    "PROPPATCH", "PURGE", "PUT", "QUERY", "REBIND", "REPORT", "SEARCH", "SOURCE", "SUBSCRIBE", "TRACE",
    "UNBIND", "UNLINK", "UNLOCK", "UNSUBSCRIBE",
];

/// Richieste che il parser di Node rifiuta con 400 prima di Express.
fn rejected_by_node(parts: &hyper::http::request::Parts) -> bool {
    let t = parts.uri.path_and_query().map(|p| p.as_str()).unwrap_or("");
    // llhttp rifiuta i byte non ASCII nel request-target (hyper li accetta).
    let target_ok = (parts.uri.scheme().is_some() || t.starts_with('/') || t == "*") && t.is_ascii();
    !target_ok
        || !NODE_METHODS.contains(&parts.method.as_str())
        || (parts.version == hyper::Version::HTTP_11 && !parts.headers.contains_key(hyper::header::HOST))
}

async fn handle(app: Rc<App>, hreq: hyper::Request<Incoming>, remote: SocketAddr) -> hyper::Response<OutBody> {
    let (parts, body) = hreq.into_parts();
    if rejected_by_node(&parts) {
        let mut out = hyper::Response::new(OutBody::empty());
        *out.status_mut() = hyper::StatusCode::BAD_REQUEST;
        out.headers_mut().insert(hyper::header::CONNECTION, hyper::header::HeaderValue::from_static("close"));
        return out;
    }
    let url = if parts.uri.scheme().is_some() {
        parts.uri.to_string()
    } else {
        parts.uri.path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into())
    };
    let mut req = Req::new(parts.method, url, parts.headers, Source::Hyper(body), remote.ip());
    let resp = dispatch(&app, &mut req).await;
    finalize(req, resp)
}

pub async fn bind(host: &str, port: u16) -> io::Result<TcpListener> {
    // Un indirizzo IP si usa com'e': niente risoluzione DNS (che in tokio
    // passerebbe da un thread del pool bloccante).
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return TcpListener::bind(SocketAddr::new(ip, port)).await;
    }
    let addr = tokio::net::lookup_host((host, port))
        .await?
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("getaddrinfo ENOTFOUND {host}")))?;
    TcpListener::bind(addr).await
}

/// Accetta connessioni finche' `shutdown` non diventa true, poi chiude
/// dolcemente quelle aperte e ritorna quando sono tutte chiuse.
pub async fn run(listener: TcpListener, app: Rc<App>, mut shutdown: watch::Receiver<bool>) {
    let permits = std::sync::Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        let permit = tokio::select! {
            p = permits.clone().acquire_owned() => match p { Ok(p) => p, Err(_) => break },
            _ = shutdown.changed() => break,
        };
        let (stream, remote) = tokio::select! {
            r = listener.accept() => match r {
                Ok(x) => x,
                Err(e) => {
                    crate::log_error!("[calib-telemetry] accept fallita: {e}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            },
            _ = shutdown.changed() => break,
        };
        let _ = stream.set_nodelay(true);
        let app = app.clone();
        let mut conn_shutdown = shutdown.clone();
        tokio::task::spawn_local(async move {
            let _permit = permit;
            serve_connection(stream, remote, app, &mut conn_shutdown).await;
        });
    }
    drop(listener);
    let _ = permits.acquire_many(MAX_CONNECTIONS as u32).await;
}

async fn serve_connection(stream: TcpStream, remote: SocketAddr, app: Rc<App>, shutdown: &mut watch::Receiver<bool>) {
    let service = hyper::service::service_fn(move |req: hyper::Request<Incoming>| {
        let fut = handle(app.clone(), req, remote);
        async move { Ok::<_, Infallible>(fut.await) }
    });
    let mut builder = http1::Builder::new();
    builder
        .timer(TokioTimer)
        .header_read_timeout(HEADER_READ_TIMEOUT)
        .keep_alive(true)
        // Come il limite di 16 KiB di Node sugli header: oltre, 431.
        .max_buf_size(16 * 1024);
    let conn = builder.serve_connection(Io(stream), service);
    tokio::pin!(conn);
    if *shutdown.borrow() {
        conn.as_mut().graceful_shutdown();
    }
    let res = tokio::select! {
        r = conn.as_mut() => r,
        _ = shutdown.changed() => {
            conn.as_mut().graceful_shutdown();
            conn.as_mut().await
        }
    };
    let _ = res;
}
