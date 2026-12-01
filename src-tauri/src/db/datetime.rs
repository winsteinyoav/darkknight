//! Pure-Rust Howard Hinnant Gregorian civil-date calendar arithmetic (`ARCH-075`, zero chrono).
//! Supports ISO-8601 (`YYYY-MM-DDTHH:MM:SS[.fff][Z|±HH:MM]`) and EXIF (`YYYY:MM:DD HH:MM:SS`).

#[inline]
fn is_leap_year(y: i64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || y % 400 == 0
}

#[inline]
fn days_in_month(y: i64, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(y) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Howard Hinnant's exact civil-to-days algorithm (Unix epoch `1970-01-01` = `0`).
#[inline]
pub(crate) fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) as u64 + 2) / 5 + (d as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

/// Howard Hinnant's exact days-to-civil inverse algorithm (handles leap years & negative epochs).
#[inline]
pub(crate) fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

fn parse_u32_ascii(s: &str) -> Option<u32> {
    if !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u32>().ok()
}

struct ParsedTimestamp<'a> {
    local_epoch: i64,
    tz_offset_secs: i64,
    is_exif: bool,
    frac: &'a str,
    tz_suffix: &'a str,
}

fn parse_timestamp_parts(raw: &str) -> Option<ParsedTimestamp<'_>> {
    let s = raw.trim();
    let b = s.as_bytes();
    if b.len() < 19 {
        return None;
    }
    let sep = b[4];
    if (sep != b'-' && sep != b':') || b[7] != sep || b[13] != b':' || b[16] != b':' {
        return None;
    }
    if !matches!(b[10], b'T' | b't' | b' ') {
        return None;
    }
    let is_exif = sep == b':';
    let year = parse_u32_ascii(&s[0..4])? as i64;
    let month = parse_u32_ascii(&s[5..7])?;
    let day = parse_u32_ascii(&s[8..10])?;
    let hour = parse_u32_ascii(&s[11..13])?;
    let min = parse_u32_ascii(&s[14..16])?;
    let sec = parse_u32_ascii(&s[17..19])?;
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }
    if hour > 23 || min > 59 || sec > 59 {
        return None;
    }

    let mut rest = &s[19..];
    let mut frac = "";
    if rest.starts_with('.') {
        let n = rest[1..].bytes().take_while(|c| c.is_ascii_digit()).count();
        if n > 0 {
            frac = &rest[..1 + n];
            rest = &rest[1 + n..];
        }
    }

    let (tz_offset_secs, tz_suffix) = if rest.is_empty() {
        (0, if is_exif { "" } else { "Z" })
    } else if rest.eq_ignore_ascii_case("Z") {
        (0, "Z")
    } else if matches!(rest.as_bytes()[0], b'+' | b'-') {
        let sign = if rest.as_bytes()[0] == b'-' { -1 } else { 1 };
        let (th, tm) = match rest.len() {
            6 if rest.as_bytes()[3] == b':' => {
                (parse_u32_ascii(&rest[1..3])?, parse_u32_ascii(&rest[4..6])?)
            }
            5 => (parse_u32_ascii(&rest[1..3])?, parse_u32_ascii(&rest[3..5])?),
            _ => return None,
        };
        if th > 23 || tm > 59 {
            return None;
        }
        (sign * ((th as i64) * 3600 + (tm as i64) * 60), rest)
    } else {
        return None;
    };

    let days = days_from_civil(year, month, day);
    let local_epoch = days * 86_400 + (hour as i64) * 3600 + (min as i64) * 60 + (sec as i64);
    Some(ParsedTimestamp {
        local_epoch,
        tz_offset_secs,
        is_exif,
        frac,
        tz_suffix,
    })
}

/// Parses ISO-8601 (`2024-02-28T23:30:00Z`) or EXIF (`2024:02:28 23:30:00`) timestamps into
/// UTC Unix epoch seconds without external chrono dependencies.
pub fn parse_timestamp_epoch_seconds(raw: &str) -> Option<i64> {
    let parsed = parse_timestamp_parts(raw)?;
    Some(parsed.local_epoch - parsed.tz_offset_secs)
}

/// Shifts an ISO-8601 or EXIF (`YYYY:MM:DD HH:MM:SS`) timestamp by `offset_seconds` using exact
/// Howard Hinnant Gregorian calendar arithmetic (leap years, month/year rollovers, negative shifts).
pub fn shift_timestamp_by_seconds(raw: &str, offset_seconds: i64) -> Option<String> {
    let p = parse_timestamp_parts(raw)?;
    let shifted = p.local_epoch.checked_add(offset_seconds)?;
    let days = shifted.div_euclid(86_400);
    let sod = shifted.rem_euclid(86_400) as u32;
    let (y, m, d) = civil_from_days(days);
    let (hh, mm, ss) = (sod / 3600, (sod % 3600) / 60, sod % 60);
    if p.is_exif {
        Some(format!(
            "{:04}:{:02}:{:02} {:02}:{:02}:{:02}",
            y, m, d, hh, mm, ss
        ))
    } else {
        Some(format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}{}{}",
            y, m, d, hh, mm, ss, p.frac, p.tz_suffix
        ))
    }
}
