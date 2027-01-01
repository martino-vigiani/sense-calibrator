//! `req.ip` di Express con `app.set('trust proxy', 'loopback')`: pacchetti
//! `forwarded` 0.2, `proxy-addr` 2.0.7 e `ipaddr.js` 1.9.1 (con le loro
//! stranezze: IPv4 in ottale/esadecimale/intero unico, zone IPv6). Serve
//! solo come chiave dei rate limit, mai salvato.

/// `forwarded(req)`: indirizzo del socket, poi X-Forwarded-For dal fondo
/// (voci vuote saltate, spazi ai lati tolti).
fn forwarded_list(header: &str) -> Vec<&str> {
    let b = header.as_bytes();
    let mut list = Vec::new();
    let (mut start, mut end) = (b.len(), b.len());
    for i in (0..b.len()).rev() {
        match b[i] {
            b' ' => {
                if start == end {
                    start = i;
                    end = i;
                }
            }
            b',' => {
                if start != end {
                    list.push(&header[start..end]);
                }
                start = i;
                end = i;
            }
            _ => start = i,
        }
    }
    if start != end {
        list.push(&header[start..end]);
    }
    list
}

/// Reti di Cloudflare (https://www.cloudflare.com/ips/), come in server.js.
const CLOUDFLARE_V4: &[([u32; 4], u32)] = &[
    ([173, 245, 48, 0], 20), ([103, 21, 244, 0], 22), ([103, 22, 200, 0], 22), ([103, 31, 4, 0], 22),
    ([141, 101, 64, 0], 18), ([108, 162, 192, 0], 18), ([190, 93, 240, 0], 20), ([188, 114, 96, 0], 20),
    ([197, 234, 240, 0], 22), ([198, 41, 128, 0], 17), ([162, 158, 0, 0], 15), ([104, 16, 0, 0], 13),
    ([104, 24, 0, 0], 14), ([172, 64, 0, 0], 13), ([131, 0, 72, 0], 22),
];
/// Primi due gruppi e lunghezza del prefisso (tutti di al piu' 32 bit).
const CLOUDFLARE_V6: &[(u32, u32, u32)] = &[(0x2400, 0xcb00, 32), (0x2606, 0x4700, 32), (0x2803, 0xf800, 32), (0x2405, 0xb500, 32), (0x2405, 0x8100, 32), (0x2a06, 0x98c0, 29), (0x2c0f, 0xf248, 32)];

fn is_cloudflare(addr: &str) -> bool {
    let v4 = |o: [u32; 4]| o.iter().fold(0u32, |n, x| n << 8 | x);
    let in_v4 = |ip: u32| CLOUDFLARE_V4.iter().any(|&(net, bits)| (ip ^ v4(net)) >> (32 - bits) == 0);
    match parse(addr) {
        Some(Addr::V4(o)) => in_v4(v4(o)),
        Some(Addr::V6(p)) if p[..5].iter().all(|&x| x == 0) && p[5] == 0xffff => in_v4(p[6] << 16 | p[7]),
        Some(Addr::V6(p)) => CLOUDFLARE_V6.iter().any(|&(a, b, bits)| ((p[0] << 16 | p[1]) ^ (a << 16 | b)) >> (32 - bits) == 0),
        None => false,
    }
}

/// `proxyaddr(req, fn)`: risale la catena finche' gli indirizzi sono fidati
/// (127.0.0.1/8, ::1/128, e Cloudflare solo subito dopo nginx); l'ultimo
/// restituito e' `req.ip`.
pub fn client_ip(socket: &str, xff: Option<&str>) -> String {
    let mut addrs = vec![socket];
    if let Some(x) = xff {
        addrs.extend(forwarded_list(x));
    }
    let mut last = addrs.len() - 1;
    for (i, a) in addrs.iter().enumerate().take(addrs.len() - 1) {
        if !trusted(a) && !(i == 1 && is_cloudflare(a)) {
            last = i;
            break;
        }
    }
    addrs[last].to_string()
}

/// `ipKey`: chiave di tutti i limiti per indirizzo. Un IPv6 vale per il suo /64,
/// un IPv4 scritto come IPv6 e' un IPv4; cio' che non e' un indirizzo resta com'e'.
pub fn limit_key(ip: &str) -> String {
    match parse(ip) {
        Some(Addr::V4(o)) => format!("{}.{}.{}.{}", o[0], o[1], o[2], o[3]),
        Some(Addr::V6(p)) if p[..5].iter().all(|&x| x == 0) && p[5] == 0xffff => {
            format!("{}.{}.{}.{}", p[6] >> 8, p[6] & 0xff, p[7] >> 8, p[7] & 0xff)
        }
        Some(Addr::V6(p)) => format!("{:x}:{:x}:{:x}:{:x}::/64", p[0], p[1], p[2], p[3]),
        None => ip.to_string(),
    }
}

/// Indirizzo analizzato da ipaddr.js.
enum Addr {
    V4([u32; 4]),
    V6([u32; 8]),
}

fn trusted(addr: &str) -> bool {
    match parse(addr) {
        Some(Addr::V4(o)) => o[0] == 127,
        Some(Addr::V6(p)) => {
            if p[..5].iter().all(|&x| x == 0) && p[5] == 0xffff {
                // IPv4-mapped: confrontato con 127.0.0.1/8
                (p[6] >> 8) == 127
            } else {
                p[..7].iter().all(|&x| x == 0) && p[7] == 1
            }
        }
        None => false,
    }
}

/// `ipaddr.parse` dopo `ipaddr.isValid`: prima IPv6, poi IPv4.
fn parse(s: &str) -> Option<Addr> {
    if s.contains(':')
        && let Some(p) = parse_v6(s)
    {
        return Some(Addr::V6(p));
    }
    parse_v4(s).map(Addr::V4)
}

/// `parseInt(s)` di JS su cifre gia' controllate: None = NaN.
fn parse_int(s: &str, radix: u32) -> Option<f64> {
    let digits: String = s.chars().take_while(|c| c.is_digit(radix)).collect();
    if digits.is_empty() {
        return None;
    }
    let mut v = 0f64;
    for c in digits.chars() {
        v = v * f64::from(radix) + f64::from(c.to_digit(radix)?);
    }
    Some(v)
}

/// `parseInt(s)` senza radice: "0x"/"0X" esadecimale, altrimenti decimale.
fn parse_int_auto_radix(s: &str) -> Option<f64> {
    match s.get(..2) {
        Some("0x" | "0X") => parse_int(&s[2..], 16),
        _ => parse_int(s, 10),
    }
}

/// `parseIntAuto` di ipaddr.js: "0..." ottale (salvo "0x"), il resto come
/// `parseInt(s)`. Nota: "0X1f" diventa ottale e vale 0.
fn parse_int_ipaddr(s: &str) -> Option<f64> {
    let b = s.as_bytes();
    if b.first() == Some(&b'0') && b.get(1) != Some(&b'x') { parse_int(s, 8) } else { parse_int_auto_radix(s) }
}

/// Una parte IPv4 di ipaddr.js: `0?\d+` oppure `0x[a-f0-9]+` (senza
/// distinzione maiuscole).
fn is_v4_part(p: &str) -> bool {
    let b = p.as_bytes();
    if b.len() > 2 && b[0] == b'0' && (b[1] == b'x' || b[1] == b'X') {
        return b[2..].iter().all(u8::is_ascii_hexdigit);
    }
    !b.is_empty() && b.iter().all(u8::is_ascii_digit)
}

fn parse_v4(s: &str) -> Option<[u32; 4]> {
    let parts: Vec<&str> = s.split('.').collect();
    let in_byte = |v: f64| (0.0..=255.0).contains(&v);
    match parts.len() {
        4 if parts.iter().all(|p| is_v4_part(p)) => {
            let mut o = [0u32; 4];
            for (i, p) in parts.iter().enumerate() {
                let v = parse_int_ipaddr(p)?;
                if !in_byte(v) {
                    return None;
                }
                o[i] = v as u32;
            }
            Some(o)
        }
        1 if is_v4_part(s) => {
            let v = parse_int_ipaddr(s)?;
            if !(0.0..=4_294_967_295.0).contains(&v) {
                return None;
            }
            let v = v as u32;
            Some([v >> 24, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff])
        }
        _ => None,
    }
}

/// `expandIPv6(string, parts)` di ipaddr.js.
fn expand_v6(s: &str, parts: usize) -> Option<Vec<Option<f64>>> {
    if s.find("::") != s.rfind("::") {
        return None;
    }
    // Zona: qui arriva solo come `%[0-9a-z]+` finale (le regex native e
    // transitional lo garantiscono), e si toglie.
    let mut st = s.to_string();
    if let Some(i) = s.find('%') {
        st.truncate(i);
    }
    let mut colons = st.matches(':').count() as i64;
    if st.starts_with("::") {
        colons -= 1;
    }
    if st.ends_with("::") {
        colons -= 1;
    }
    if colons > parts as i64 {
        return None;
    }
    let mut replacement = String::from(":");
    for _ in 0..(parts as i64 - colons) {
        replacement.push_str("0:");
    }
    let mut st = st.replacen("::", &replacement, 1);
    if st.starts_with(':') {
        st.remove(0);
    }
    if st.ends_with(':') {
        st.pop();
    }
    Some(st.split(':').map(|p| parse_int(p, 16)).collect())
}

/// Regex `native` di ipaddr.js: `^(::)?((?:[0-9a-f]+::?)+)?([0-9a-f]+)?(::)?(%[0-9a-z]{1,})?$`.
fn native_ok(s: &str) -> bool {
    let (main, zone) = match s.find('%') {
        Some(i) => (&s[..i], Some(&s[i + 1..])),
        None => (s, None),
    };
    if zone.is_some_and(|z| z.is_empty() || !z.bytes().all(|b| b.is_ascii_alphanumeric())) {
        return false;
    }
    let b = main.as_bytes();
    if !b.iter().all(|&c| c.is_ascii_hexdigit() || c == b':') {
        return false;
    }
    // Inizio: niente ':' singolo (solo "::"); corse di ':' di al piu' 2
    // (salvo la coda "::" + "::", che expandIPv6 rifiuta comunque).
    if b.first() == Some(&b':') && b.get(1) != Some(&b':') {
        return false;
    }
    let mut run = 0;
    for &c in b {
        run = if c == b':' { run + 1 } else { 0 };
        if run > 4 {
            return false;
        }
    }
    true
}

fn parse_v6(s: &str) -> Option<[u32; 8]> {
    let parts: Vec<Option<f64>> = if native_ok(s) {
        expand_v6(s, 8)?
    } else {
        // `transitional`: prefisso IPv6 terminato da ':' + IPv4 + zona.
        let (main, zone) = match s.find('%') {
            Some(i) => (&s[..i], &s[i..]),
            None => (s, ""),
        };
        if !zone.is_empty() && (zone.len() < 2 || !zone[1..].bytes().all(|b| b.is_ascii_alphanumeric())) {
            return None;
        }
        let colon = main.rfind(':')?;
        let (v6, v4) = (&main[..=colon], &main[colon + 1..]);
        let v4parts: Vec<&str> = v4.split('.').collect();
        if v4parts.len() != 4 || !v4parts.iter().all(|p| is_v4_part(p)) {
            return None;
        }
        let pre_ok = v6 == "::" || (native_ok(v6) && v6.as_bytes().first().is_some_and(u8::is_ascii_hexdigit)) || (v6.starts_with("::") && native_ok(v6));
        if !pre_ok {
            return None;
        }
        let mut p = expand_v6(&format!("{}{}", &v6[..v6.len() - 1], zone), 6)?;
        let mut oct = [0f64; 4];
        for (i, x) in v4parts.iter().enumerate() {
            let v = parse_int_auto_radix(x)?;
            if !(0.0..=255.0).contains(&v) {
                return None;
            }
            oct[i] = v;
        }
        p.push(Some(oct[0] * 256.0 + oct[1]));
        p.push(Some(oct[2] * 256.0 + oct[3]));
        p
    };
    if parts.len() != 8 {
        return None;
    }
    let mut out = [0u32; 8];
    for (i, p) in parts.iter().enumerate() {
        let v = (*p)?;
        if !(0.0..=65535.0).contains(&v) {
            return None;
        }
        out[i] = v as u32;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catena_x_forwarded_for() {
        assert_eq!(client_ip("127.0.0.1", None), "127.0.0.1");
        assert_eq!(client_ip("127.0.0.1", Some("10.0.0.1")), "10.0.0.1");
        assert_eq!(client_ip("127.0.0.1", Some("1.1.1.1, 2.2.2.2 , ")), "2.2.2.2");
        assert_eq!(client_ip("127.0.0.1", Some("1.2.3.4, 127.0.0.5")), "1.2.3.4");
        assert_eq!(client_ip("127.0.0.1", Some("1.2.3.4, ::1")), "1.2.3.4");
        assert_eq!(client_ip("127.0.0.1", Some("1.2.3.4, ::ffff:127.0.0.1")), "1.2.3.4");
        assert_eq!(client_ip("127.0.0.1", Some("1.2.3.4, 2130706433")), "1.2.3.4");
        assert_eq!(client_ip("127.0.0.1", Some("1.2.3.4, 0x7f.0.0.1")), "1.2.3.4");
        assert_eq!(client_ip("127.0.0.1", Some("1.2.3.4, 0177.0.0.1")), "1.2.3.4");
        assert_eq!(client_ip("127.0.0.1", Some("1.2.3.4, 127.1")), "127.1");
        assert_eq!(client_ip("127.0.0.1", Some("1.2.3.4, ciao")), "ciao");
        assert_eq!(client_ip("127.0.0.1", Some("2130706433")), "2130706433");
        assert_eq!(client_ip("10.0.0.9", Some("1.2.3.4")), "10.0.0.9");
        assert_eq!(client_ip("127.0.0.1", Some("1.2. 3.4")), "1.2. 3.4");
    }

    #[test]
    fn dietro_cloudflare() {
        let ip = |x| client_ip("127.0.0.1", Some(x));
        assert_eq!(ip("203.0.113.7, 172.71.1.2"), "203.0.113.7");
        assert_eq!(ip("2001:db8::7, 2400:cb00:1::5"), "2001:db8::7");
        assert_eq!(ip("203.0.113.7, ::ffff:162.158.0.1"), "203.0.113.7");
        // Cio' che il client scrive a sinistra non conta.
        assert_eq!(ip("9.9.9.9, 203.0.113.7, 172.71.1.2"), "203.0.113.7");
        assert_eq!(ip("9.9.9.9, 104.16.0.1, 172.71.1.2"), "104.16.0.1");
        // Fuori dalle reti, o senza catena.
        assert_eq!(ip("203.0.113.7, 172.72.0.1"), "172.72.0.1");
        assert_eq!(ip("203.0.113.7, 2a06:98c8::1"), "2a06:98c8::1");
        assert_eq!(ip("172.71.1.2"), "172.71.1.2");
    }

    #[test]
    fn ipaddr_js() {
        assert!(matches!(parse("::1"), Some(Addr::V6(p)) if p[7] == 1));
        assert!(parse("::").is_some());
        assert!(parse("1::").is_some());
        assert!(parse("1:2:3:4:5:6:7:8").is_some());
        assert!(parse("1:2:3:4:5:6:7:8:9").is_none());
        assert!(parse("fe80::1%eth0").is_some());
        assert!(parse(":::1").is_none());
        assert!(parse("1::2::3").is_none());
        assert!(parse("::ffff:1.2.3.4").is_some());
        assert!(parse("12345::1").is_none());
        assert!(matches!(parse("09.0.0.1"), Some(Addr::V4([0, 0, 0, 1]))));
        assert!(matches!(parse("0X1f.0.0.1"), Some(Addr::V4([0, 0, 0, 1]))));
        assert!(parse("256.0.0.1").is_none());
        assert!(parse("1.2.3").is_none());
    }
}
