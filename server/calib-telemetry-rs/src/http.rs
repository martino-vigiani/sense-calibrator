//! Richiesta e risposta con cio' che server.js usava di Express: header come
//! li vede Node, lettura del body con limiti, `res.json` con ETag debole e
//! 304, HEAD, Content-Length.
//!
//! Adattato da `gattoserver/Backend-rs/src/http/{req,resp,fresh}.rs` e
//! `src/server.rs` (stesso autore).

use std::borrow::Cow;
use std::net::IpAddr;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::body::{Frame, Incoming, SizeHint};
use hyper::header::{HeaderName, HeaderValue};
use hyper::{HeaderMap, Method};

/// Tempo massimo per ricevere una richiesta intera, body compreso (come
/// `server.requestTimeout` di Node 22).
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(300);

/// Body ancora da leggere dopo una risposta d'errore: si scarta (come fanno
/// Node e body-parser, cosi' il browser vede la risposta e non un reset),
/// ma con un tetto.
const DRAIN_MAX_BYTES: usize = 8 * 1024 * 1024;
const DRAIN_MAX_TIME: Duration = Duration::from_secs(30);

/// Errore di lettura o di parse del body, come quelli di body-parser:
/// status e `err.type` (o `err.name`) per la riga di log dell'error handler.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BodyError {
    pub status: u16,
    pub kind: &'static str,
}

pub(crate) enum Source {
    Hyper(Incoming),
    #[cfg_attr(not(test), allow(dead_code))]
    Mem(Option<Bytes>),
    /// Un client che non manda piu' niente.
    #[cfg(test)]
    Stalled,
    Done,
}

pub struct Req {
    pub method: Method,
    /// `req.originalUrl`: il request-target com'e' arrivato.
    pub url: String,
    /// Pathname grezzo, non decodificato (parseurl).
    pub path: String,
    pub headers: HeaderMap,
    /// Indirizzo del socket (nginx, in produzione).
    pub remote: IpAddr,
    /// Header impostati dai middleware (sicurezza, CORS, RateLimit,
    /// Retry-After): restano su qualunque risposta, come su `res` in Express.
    pub res_headers: Vec<(&'static str, String)>,
    pub(crate) source: Source,
    deadline: tokio::time::Instant,
}

/// Header che Node tiene solo alla prima occorrenza (gli altri ripetuti si
/// uniscono con ", ").
const DROP_DUPLICATES: &[&str] = &[
    "age", "authorization", "content-length", "content-type", "etag", "expires", "from", "host",
    "if-modified-since", "if-unmodified-since", "last-modified", "location", "max-forwards",
    "proxy-authorization", "referer", "retry-after", "server", "user-agent",
];

/// Valore di un header come stringa (byte non ASCII letti come latin1, come Node).
fn value_str(v: &HeaderValue) -> Cow<'_, str> {
    match v.to_str() {
        Ok(s) => Cow::Borrowed(s),
        Err(_) => Cow::Owned(v.as_bytes().iter().map(|&b| b as char).collect()),
    }
}

impl Req {
    pub(crate) fn new(method: Method, url: String, headers: HeaderMap, source: Source, remote: IpAddr) -> Req {
        let path = url_pathname(&url);
        Req {
            method,
            url,
            path,
            headers,
            remote,
            res_headers: Vec::new(),
            source,
            deadline: tokio::time::Instant::now() + REQUEST_TIMEOUT,
        }
    }

    #[cfg(test)]
    pub fn for_test(method: Method, url: &str, headers: &[(&str, &str)], body: Option<&[u8]>) -> Req {
        let mut h = HeaderMap::new();
        for (k, v) in headers {
            if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
                h.append(k, v);
            }
        }
        if let Some(b) = body
            && !h.contains_key("content-length")
            && !h.contains_key("transfer-encoding")
        {
            h.insert("content-length", b.len().into());
        }
        let src = Source::Mem(body.map(Bytes::copy_from_slice));
        Req::new(method, url.to_string(), h, src, IpAddr::from([127, 0, 0, 1]))
    }

    #[cfg(test)]
    pub fn stall(&mut self) {
        self.source = Source::Stalled;
    }

    /// `req.headers[name]` di Node: ripetuti uniti con ", " o scartati.
    pub fn header(&self, name: &str) -> Option<String> {
        let mut it = self.headers.get_all(name).iter();
        let first = value_str(it.next()?).into_owned();
        if DROP_DUPLICATES.contains(&name) {
            return Some(first);
        }
        let mut out = first;
        for v in it {
            out.push_str(", ");
            out.push_str(&value_str(v));
        }
        Some(out)
    }

    pub fn set(&mut self, name: &'static str, value: String) {
        if let Some(slot) = self.res_headers.iter_mut().find(|(k, _)| *k == name) {
            slot.1 = value;
        } else {
            self.res_headers.push((name, value));
        }
    }

    /// Il body deve arrivare entro `max` (mai oltre il limite generale).
    pub fn limit_time(&mut self, max: Duration) {
        self.deadline = self.deadline.min(tokio::time::Instant::now() + max);
    }

    /// Prossimo pezzo del body (None a fine body).
    pub async fn next_chunk(&mut self) -> Result<Option<Bytes>, BodyError> {
        loop {
            match &mut self.source {
                Source::Done => return Ok(None),
                #[cfg(test)]
                Source::Stalled => std::future::pending().await,
                Source::Mem(b) => {
                    let out = b.take();
                    self.source = Source::Done;
                    return Ok(out);
                }
                Source::Hyper(inc) => match tokio::time::timeout_at(self.deadline, inc.frame()).await {
                    Err(_) => {
                        self.source = Source::Done;
                        return Err(BodyError { status: 408, kind: "request.timeout" });
                    }
                    Ok(None) => {
                        self.source = Source::Done;
                        return Ok(None);
                    }
                    Ok(Some(Err(_))) => {
                        self.source = Source::Done;
                        return Err(BodyError { status: 400, kind: "request.aborted" });
                    }
                    Ok(Some(Ok(frame))) => {
                        if let Ok(data) = frame.into_data()
                            && !data.is_empty()
                        {
                            return Ok(Some(data));
                        }
                    }
                },
            }
        }
    }

    /// Tutto il body grezzo fino a `limit` byte (raw-body): oltre, 413.
    pub async fn read_raw(&mut self, limit: usize) -> Result<Vec<u8>, BodyError> {
        let mut out = Vec::new();
        while let Some(chunk) = self.next_chunk().await? {
            if out.len() + chunk.len() > limit {
                return Err(crate::body::too_large());
            }
            out.extend_from_slice(&chunk);
        }
        Ok(out)
    }

    /// Scarta il resto del body (con un tetto) prima di rispondere.
    pub async fn drain(&mut self) {
        if matches!(self.source, Source::Done) {
            return;
        }
        let deadline = tokio::time::Instant::now() + DRAIN_MAX_TIME;
        let mut total = 0usize;
        while let Ok(Ok(Some(c))) = tokio::time::timeout_at(deadline, self.next_chunk()).await {
            total += c.len();
            if total > DRAIN_MAX_BYTES {
                break;
            }
        }
        self.source = Source::Done;
    }
}

/// `parseurl(req).pathname`: per la forma assoluta (`http://host/x?y`) il
/// percorso dopo l'host; altrimenti tutto fino a `?` (o `#`).
fn url_pathname(url: &str) -> String {
    let rest = if url.starts_with('/') {
        url
    } else if let Some(i) = url.find("://") {
        let after = &url[i + 3..];
        match after.find(['/', '?', '#']) {
            Some(j) if after[j..].starts_with('/') => &after[j..],
            Some(j) => &after[j..j], // niente percorso
            None => "",
        }
    } else {
        url
    };
    let end = rest.find(['?', '#']).unwrap_or(rest.len());
    let p = &rest[..end];
    if p.is_empty() && !url.starts_with('/') { "/".to_string() } else { p.to_string() }
}

// ============================================================================
// RISPOSTA
// ============================================================================

pub struct Resp {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Bytes,
    /// `res.send`: ETag debole e 304 se la richiesta e' "fresh".
    pub send: bool,
}

impl Resp {
    /// `res.status(s).end()`.
    pub fn empty(status: u16) -> Resp {
        Resp { status, headers: Vec::new(), body: Bytes::new(), send: false }
    }

    /// `res.status(s).json(...)` (con `res.type(ct)` prima, se dato).
    pub fn json(status: u16, content_type: &'static str, body: String) -> Resp {
        Resp { status, headers: vec![("content-type", content_type.to_string())], body: Bytes::from(body), send: true }
    }

    /// `res.status(s).end(text)` con header gia' impostati (finalhandler,
    /// risposta automatica a OPTIONS).
    pub fn raw(status: u16, headers: Vec<(&'static str, String)>, body: String) -> Resp {
        Resp { status, headers, body: Bytes::from(body), send: false }
    }
}

/// `fresh` + `req.fresh` di Express per le risposte di `res.send`: solo
/// GET/HEAD con status 2xx o 304, e If-None-Match (o If-Modified-Since,
/// che qui non combacia mai: nessun Last-Modified).
fn is_fresh(req: &Req, status: u16, etag: &str) -> bool {
    if req.method != Method::GET && req.method != Method::HEAD {
        return false;
    }
    if !((200..300).contains(&status) || status == 304) {
        return false;
    }
    let hv = |n: &str| req.headers.get(n).and_then(|v| v.to_str().ok()).filter(|v| !v.is_empty());
    let modified_since = hv("if-modified-since");
    let none_match = hv("if-none-match");
    if modified_since.is_none() && none_match.is_none() {
        return false;
    }
    if let Some(cc) = hv("cache-control")
        && cc.split(',').any(|d| d.trim() == "no-cache")
    {
        return false;
    }
    if let Some(nm) = none_match
        && nm != "*"
    {
        let matched = nm
            .split([' ', ','])
            .filter(|t| !t.is_empty())
            .any(|m| m == etag || format!("W/{etag}") == m || format!("W/{m}") == etag);
        if !matched {
            return false;
        }
    }
    if modified_since.is_some() {
        return false; // nessun Last-Modified: parseHttpDate(undefined) → NaN
    }
    true
}

/// Completa la risposta come Express e Node: header dei middleware piu'
/// quelli della risposta, ETag e 304 di `res.send`, Content-Length, HEAD.
pub fn finalize(req: Req, resp: Resp) -> hyper::Response<OutBody> {
    let mut headers = HeaderMap::new();
    let mut put = |k: &str, v: &str| {
        if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_bytes(v.as_bytes())) {
            headers.insert(k, v);
        }
    };
    for (k, v) in req.res_headers.iter().chain(resp.headers.iter()) {
        put(k, v);
    }
    let mut status = resp.status;
    let mut body = resp.body;
    if resp.send {
        if !headers.contains_key("etag") {
            let tag = crate::util::weak_etag(&body);
            if let Ok(v) = HeaderValue::from_str(&tag) {
                headers.insert("etag", v);
            }
        }
        let tag = headers.get("etag").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        if is_fresh(&req, status, &tag) {
            status = 304;
        }
        if status == 204 || status == 304 {
            headers.remove("content-type");
            headers.remove("content-length");
            headers.remove("transfer-encoding");
            body = Bytes::new();
        }
    }
    let no_body_status = status == 204 || status == 304 || (100..200).contains(&status);
    if !no_body_status {
        headers.insert("content-length", body.len().into());
    }
    if no_body_status || req.method == Method::HEAD {
        body = Bytes::new();
    }
    let mut out = hyper::Response::new(OutBody(Some(body)));
    *out.status_mut() = hyper::StatusCode::from_u16(status).unwrap_or(hyper::StatusCode::INTERNAL_SERVER_ERROR);
    *out.headers_mut() = headers;
    out
}

/// Body consegnato a hyper: un unico pezzo.
pub struct OutBody(Option<Bytes>);

impl OutBody {
    pub fn empty() -> OutBody {
        OutBody(None)
    }
}

impl hyper::body::Body for OutBody {
    type Data = Bytes;
    type Error = std::convert::Infallible;

    fn poll_frame(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        let b = self.get_mut().0.take();
        Poll::Ready(b.filter(|b| !b.is_empty()).map(|b| Ok(Frame::data(b))))
    }

    fn is_end_stream(&self) -> bool {
        self.0.as_ref().is_none_or(Bytes::is_empty)
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.0.as_ref().map_or(0, |b| b.len() as u64))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pathname_come_parseurl() {
        assert_eq!(url_pathname("/a/b?c=1"), "/a/b");
        assert_eq!(url_pathname("/a#x"), "/a");
        assert_eq!(url_pathname("http://h/api/calib/health?x"), "/api/calib/health");
        assert_eq!(url_pathname("http://h?x"), "/");
        assert_eq!(url_pathname("*"), "*");
    }

    #[test]
    fn header_ripetuti_come_node() {
        let r = Req::for_test(
            Method::GET,
            "/",
            &[("origin", "https://a"), ("origin", "https://b"), ("content-type", "x/y"), ("content-type", "z/w")],
            None,
        );
        assert_eq!(r.header("origin").as_deref(), Some("https://a, https://b"));
        assert_eq!(r.header("content-type").as_deref(), Some("x/y"));
    }
}
