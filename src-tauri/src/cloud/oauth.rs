//! OAuth 2.0 PKCE (`S256`) Loopback Flow & OS Keychain Token Store for Google Photos (`v0.63.0`).
//!
//! Security guarantees:
//! - Uses `photoslibrary.appendonly` + `photoslibrary.readonly.appcreateddata` (supported post-2025).
//! - Refresh token & client secret are stored in OS Keychain (`keyring`: Windows Credential Manager /
//!   macOS Keychain) and NEVER written to `catalog.db` or returned to the React WebView.
//! - Ephemeral loopback server binds strictly to `127.0.0.1:0` with a 2-minute timeout and CSRF `state`.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::{open_google_url_in_browser, GooglePhotosAuthStatus};

const KEYRING_SERVICE: &str = "com.darkknight.app.google_photos";
const KEYRING_SECRET_KEY: &str = "oauth_client_secret";
const KEYRING_REFRESH_KEY: &str = "oauth_refresh_token";

pub const GOOGLE_PHOTOS_SCOPES: &str =
    "https://www.googleapis.com/auth/photoslibrary.appendonly https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata";

#[derive(Debug, Default)]
struct CachedTokenState {
    access_token: Option<String>,
    expires_at: Option<Instant>,
    mem_refresh_token: Option<String>,
    mem_client_secret: Option<String>,
}

static TOKEN_CACHE: OnceLock<Mutex<CachedTokenState>> = OnceLock::new();

fn token_cache() -> &'static Mutex<CachedTokenState> {
    TOKEN_CACHE.get_or_init(|| Mutex::new(CachedTokenState::default()))
}

fn keyring_set(key: &str, value: &str) -> bool {
    keyring::Entry::new(KEYRING_SERVICE, key)
        .and_then(|e| e.set_password(value))
        .is_ok()
}

fn keyring_get(key: &str) -> Option<String> {
    keyring::Entry::new(KEYRING_SERVICE, key)
        .ok()
        .and_then(|e| e.get_password().ok())
        .filter(|s| !s.trim().is_empty())
}

fn keyring_delete(key: &str) {
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, key) {
        let _ = entry.delete_credential();
    }
}

pub fn store_client_secret(secret: &str) -> bool {
    let clean = secret.trim().to_string();
    if let Ok(mut st) = token_cache().lock() {
        st.mem_client_secret = if clean.is_empty() {
            None
        } else {
            Some(clean.clone())
        };
    }
    if clean.is_empty() {
        keyring_delete(KEYRING_SECRET_KEY);
        true
    } else {
        keyring_set(KEYRING_SECRET_KEY, &clean)
    }
}

fn load_client_secret() -> Option<String> {
    if let Ok(st) = token_cache().lock() {
        if let Some(s) = &st.mem_client_secret {
            return Some(s.clone());
        }
    }
    keyring_get(KEYRING_SECRET_KEY).or_else(|| {
        option_env!("DARKKNIGHT_GOOGLE_CLIENT_SECRET")
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
    })
}

fn store_refresh_token(refresh: &str) -> bool {
    let clean = refresh.trim().to_string();
    if let Ok(mut st) = token_cache().lock() {
        st.mem_refresh_token = Some(clean.clone());
    }
    keyring_set(KEYRING_REFRESH_KEY, &clean)
}

fn load_refresh_token() -> Option<String> {
    if let Ok(st) = token_cache().lock() {
        if let Some(t) = &st.mem_refresh_token {
            return Some(t.clone());
        }
    }
    keyring_get(KEYRING_REFRESH_KEY)
}

pub fn resolve_client_id(saved_client_id: Option<&str>) -> Option<String> {
    saved_client_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            option_env!("DARKKNIGHT_GOOGLE_CLIENT_ID")
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string)
        })
}

pub fn get_auth_status(saved_client_id: Option<&str>) -> GooglePhotosAuthStatus {
    let client_id = resolve_client_id(saved_client_id);
    let has_secret = load_client_secret().is_some();
    let has_refresh = load_refresh_token().is_some();
    let storage = if keyring_get(KEYRING_REFRESH_KEY).is_some() {
        "OS Keychain (Permanent)".to_string()
    } else if has_refresh {
        "Session Memory".to_string()
    } else {
        "Not Connected".to_string()
    };
    GooglePhotosAuthStatus {
        connected: has_refresh && client_id.is_some(),
        has_client_config: client_id.is_some() && has_secret,
        client_id,
        scopes: GOOGLE_PHOTOS_SCOPES
            .split_whitespace()
            .map(str::to_string)
            .collect(),
        token_storage: storage,
    }
}

pub fn disconnect_google_photos() {
    keyring_delete(KEYRING_REFRESH_KEY);
    if let Ok(mut st) = token_cache().lock() {
        st.access_token = None;
        st.expires_at = None;
        st.mem_refresh_token = None;
    }
}

/// Generates a high-entropy PKCE `code_verifier` (64 URL-safe chars) and its `S256` challenge.
pub fn generate_pkce_pair() -> (String, String) {
    let a = uuid::Uuid::new_v4();
    let b = uuid::Uuid::new_v4();
    let mut raw = [0u8; 32];
    raw[..16].copy_from_slice(a.as_bytes());
    raw[16..].copy_from_slice(b.as_bytes());
    let verifier = URL_SAFE_NO_PAD.encode(raw);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                use std::fmt::Write as _;
                let _ = write!(&mut out, "%{:02X}", b);
            }
        }
    }
    out
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
            out.push(bytes[i]);
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Parses `code` and `state` (or `error`) from the first HTTP request line of the loopback redirect.
pub fn parse_oauth_callback_request(request_line: &str) -> Result<(String, String), String> {
    let target = request_line
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| "Malformed OAuth callback request".to_string())?;
    let query = target.split_once('?').map(|(_, q)| q).unwrap_or_default();
    let mut code = None;
    let mut state = None;
    let mut err = None;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            match k {
                "code" => code = Some(percent_decode(v)),
                "state" => state = Some(percent_decode(v)),
                "error" => err = Some(percent_decode(v)),
                _ => {}
            }
        }
    }
    if let Some(e) = err {
        return Err(format!("Google OAuth denied: {}", e));
    }
    match (code, state) {
        (Some(c), Some(s)) if !c.is_empty() && !s.is_empty() => Ok((c, s)),
        _ => Err("Google OAuth callback missing code or state".to_string()),
    }
}

#[derive(Debug, Deserialize)]
struct TokenResponse {
    access_token: String,
    expires_in: Option<u64>,
    refresh_token: Option<String>,
}

/// Runs the interactive OAuth 2.0 PKCE loopback login in the user's browser and stores the
/// resulting refresh token securely in the OS Keychain.
pub fn connect_google_photos(
    client_id: &str,
    client_secret: Option<&str>,
) -> Result<GooglePhotosAuthStatus, String> {
    let cid = client_id.trim();
    if cid.is_empty() {
        return Err("Google OAuth Client ID is required".to_string());
    }
    if let Some(sec) = client_secret.map(str::trim).filter(|s| !s.is_empty()) {
        store_client_secret(sec);
    }
    let resolved_secret = load_client_secret();

    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Failed to bind OAuth loopback listener: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read loopback port: {}", e))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{}/callback", port);
    let (verifier, challenge) = generate_pkce_pair();
    let expected_state = uuid::Uuid::new_v4().simple().to_string();

    let auth_url = format!(
        "https://accounts.google.com/o/oauth2/v2/auth?client_id={}&redirect_uri={}&response_type=code&scope={}&access_type=offline&prompt=consent&code_challenge={}&code_challenge_method=S256&state={}",
        percent_encode(cid),
        percent_encode(&redirect_uri),
        percent_encode(GOOGLE_PHOTOS_SCOPES),
        percent_encode(&challenge),
        percent_encode(&expected_state),
    );
    open_google_url_in_browser(&auth_url)?;

    listener
        .set_nonblocking(true)
        .map_err(|e| format!("Failed to configure OAuth loopback timeout: {}", e))?;
    let deadline = Instant::now() + Duration::from_secs(120);
    let code = loop {
        match listener.accept() {
            Ok((mut stream, _)) => {
                // Critical on Windows (Winsock2) & macOS: accepted sockets inherit non-blocking mode!
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    // Ignore Chrome/Edge speculative preconnects that close without sending bytes
                    continue;
                }
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let target_path = first_line
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("")
                    .split('?')
                    .next()
                    .unwrap_or("");
                if target_path != "/callback" {
                    let _ = stream.write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                    continue;
                }
                let parsed = parse_oauth_callback_request(first_line).and_then(|(c, got_state)| {
                    if got_state != expected_state {
                        Err("OAuth CSRF state mismatch — aborted sign-in for safety".to_string())
                    } else {
                        Ok(c)
                    }
                });
                let html = match &parsed {
                    Ok(_) => "<html><body style='background:#0e0e11;color:#d8d8de;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0'><div style='text-align:center'><h2>Connected to DarkKnight</h2><p>You can close this tab and return to DarkKnight.</p></div></body></html>",
                    Err(_) => "<html><body style='background:#0e0e11;color:#fca5a5;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0'><div style='text-align:center'><h2>Connection Cancelled</h2><p>Return to DarkKnight to try again.</p></div></body></html>",
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    html.len(),
                    html
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
                break parsed?;
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    return Err(
                        "Timed out waiting for Google sign-in (120s). Please try again."
                            .to_string(),
                    );
                }
                std::thread::sleep(Duration::from_millis(80));
            }
            Err(e) => return Err(format!("OAuth loopback accept failed: {}", e)),
        }
    };

    let mut form: Vec<(&str, &str)> = vec![
        ("code", &code),
        ("client_id", cid),
        ("redirect_uri", &redirect_uri),
        ("grant_type", "authorization_code"),
        ("code_verifier", &verifier),
    ];
    if let Some(ref sec) = resolved_secret {
        form.push(("client_secret", sec.as_str()));
    }

    let resp = ureq::post("https://oauth2.googleapis.com/token")
        .timeout(Duration::from_secs(20))
        .send_form(&form)
        .map_err(|e| format!("Google token exchange failed: {}", sanitize_http_err(&e)))?;
    let tok: TokenResponse = resp
        .into_json()
        .map_err(|e| format!("Invalid Google token response JSON: {}", e))?;

    if let Some(ref refresh) = tok.refresh_token {
        store_refresh_token(refresh);
    } else if load_refresh_token().is_none() {
        return Err("Google did not return a refresh token — revoke DarkKnight in your Google Account security settings and reconnect once.".to_string());
    }

    let ttl = tok.expires_in.unwrap_or(3500).saturating_sub(60);
    if let Ok(mut st) = token_cache().lock() {
        st.access_token = Some(tok.access_token);
        st.expires_at = Some(Instant::now() + Duration::from_secs(ttl));
    }

    Ok(get_auth_status(Some(cid)))
}

/// Returns a valid short-lived Bearer access token, silently refreshing via the OS Keychain
/// refresh token whenever needed (zero user prompts once connected in Production mode!).
pub fn get_valid_access_token(saved_client_id: Option<&str>) -> Result<String, String> {
    if let Ok(st) = token_cache().lock() {
        if let (Some(tok), Some(exp)) = (&st.access_token, st.expires_at) {
            if Instant::now() < exp {
                return Ok(tok.clone());
            }
        }
    }

    let cid = resolve_client_id(saved_client_id)
        .ok_or_else(|| "Google OAuth Client ID is not configured".to_string())?;
    let refresh = load_refresh_token()
        .ok_or_else(|| "Google Photos is not connected — sign in first".to_string())?;
    let secret = load_client_secret();

    let mut form: Vec<(&str, &str)> = vec![
        ("client_id", cid.as_str()),
        ("refresh_token", refresh.as_str()),
        ("grant_type", "refresh_token"),
    ];
    if let Some(ref sec) = secret {
        form.push(("client_secret", sec.as_str()));
    }

    let resp = ureq::post("https://oauth2.googleapis.com/token")
        .timeout(Duration::from_secs(20))
        .send_form(&form)
        .map_err(|e| {
            let (code, oauth_err) = extract_oauth_error_code(e);
            match oauth_err.as_deref() {
                Some("invalid_grant") => {
                    disconnect_google_photos();
                    "Google session expired (if your Google Cloud app is still in Testing mode, switch it to 'In Production' and reconnect once so it stays permanent).".to_string()
                }
                Some("invalid_client") | Some("unauthorized_client") => {
                    "Google OAuth Client ID or Client Secret was rejected (invalid_client). Re-check your credentials in Drive Vault & Setup.".to_string()
                }
                Some(err_code) => format!("Google token refresh failed ({}): HTTP {}", err_code, code),
                None => format!("Failed to refresh Google access token: {}", code),
            }
        })?;
    let tok: TokenResponse = resp
        .into_json()
        .map_err(|e| format!("Invalid Google refresh response: {}", e))?;

    if let Some(ref rotated_refresh) = tok.refresh_token {
        store_refresh_token(rotated_refresh);
    }

    let ttl = tok.expires_in.unwrap_or(3500).saturating_sub(60);
    if let Ok(mut st) = token_cache().lock() {
        st.access_token = Some(tok.access_token.clone());
        st.expires_at = Some(Instant::now() + Duration::from_secs(ttl));
    }
    Ok(tok.access_token)
}

#[derive(Debug, Deserialize)]
struct OAuthErrorBody {
    error: Option<String>,
}

fn extract_oauth_error_code(err: ureq::Error) -> (String, Option<String>) {
    match err {
        ureq::Error::Status(code, resp) => {
            let status_desc = format!("HTTP {} {}", code, resp.status_text());
            let err_code = resp
                .into_json::<OAuthErrorBody>()
                .ok()
                .and_then(|b| b.error)
                .filter(|s| !s.trim().is_empty());
            (status_desc, err_code)
        }
        ureq::Error::Transport(t) => (format!("Network error: {}", t.kind()), None),
    }
}

pub(crate) fn sanitize_http_err(err: &ureq::Error) -> String {
    match err {
        ureq::Error::Status(code, resp) => {
            let body = resp.status_text().to_string();
            format!("HTTP {} {}", code, body)
        }
        ureq::Error::Transport(t) => format!("Network error: {}", t.kind()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_pkce_s256_and_oauth_callback_parsing() {
        let (v, c) = generate_pkce_pair();
        assert!(v.len() >= 43);
        let expected = URL_SAFE_NO_PAD.encode(Sha256::digest(v.as_bytes()));
        assert_eq!(c, expected);

        let (code, state) =
            parse_oauth_callback_request("GET /callback?state=abc123&code=4%2F0AQ_test HTTP/1.1")
                .unwrap();
        assert_eq!(state, "abc123");
        assert_eq!(code, "4/0AQ_test");

        let denied = parse_oauth_callback_request("GET /callback?error=access_denied HTTP/1.1");
        assert!(denied.is_err());
    }
}
