//! Small text helpers. All of them cut on character boundaries.

/// Shortens text to about `max` characters, keeping the start and the end.
pub fn clip(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    let head = max * 2 / 3;
    let tail = max - head;
    let start: String = text.chars().take(head).collect();
    let end: String = text.chars().skip(count - tail).collect();
    format!("{start} … {end}")
}

/// One line of at most `max` characters.
pub fn one_line(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        return flat;
    }
    let cut: String = flat.chars().take(max.saturating_sub(1)).collect();
    format!("{}…", cut.trim_end())
}

/// Removes every `<tag …>…</tag>` block. An unclosed block is left alone.
pub fn strip_blocks(text: &str, tag: &str) -> String {
    let close = format!("</{tag}>");
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = find_open(rest, tag) {
        let Some(end) = rest[start..].find(&close) else {
            break;
        };
        out.push_str(&rest[..start]);
        rest = &rest[start + end + close.len()..];
    }
    out.push_str(rest);
    out
}

fn find_open(text: &str, tag: &str) -> Option<usize> {
    let open = format!("<{tag}");
    text.match_indices(&open)
        .find(|(i, _)| text[i + open.len()..].starts_with(['>', ' ']))
        .map(|(i, _)| i)
}

/// Splits long text at paragraph or line ends, so one passage stays readable.
pub fn chunks(text: &str, max: usize) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = text;
    while rest.len() > max {
        let mut limit = max;
        while !rest.is_char_boundary(limit) {
            limit -= 1;
        }
        let window = &rest[..limit];
        let cut = ["\n\n", "\n", " "]
            .iter()
            .filter_map(|sep| window.rfind(sep))
            .find(|&i| i > max / 3)
            .unwrap_or(limit);
        out.push(rest[..cut].trim());
        rest = rest[cut..].trim_start();
    }
    out.push(rest.trim());
    out.retain(|c| !c.is_empty());
    out
}

/// `2026-12-25T01:24:11.830Z` as milliseconds since 1970, or 0.
pub fn parse_time(text: &str) -> i64 {
    let num = |range: std::ops::Range<usize>| -> Option<i64> { text.get(range)?.parse().ok() };
    let parse = || -> Option<i64> {
        let days = days_from_civil(num(0..4)?, num(5..7)?, num(8..10)?);
        let secs = num(11..13)? * 3600 + num(14..16)? * 60 + num(17..19)?;
        let ms = num(20..23).unwrap_or(0);
        Some((days * 86_400 + secs) * 1000 + ms)
    };
    parse().unwrap_or(0)
}

/// Milliseconds since 1970.
pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

pub fn plural(count: usize, noun: &str) -> String {
    let end = if count == 1 { "" } else { "s" };
    format!("{count} {noun}{end}")
}

pub fn date(ms: i64) -> String {
    // Howard Hinnant's civil_from_days.
    let z = ms.div_euclid(86_400_000) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn time_round_trips() {
        assert_eq!(parse_time("1970-01-01T00:00:00Z"), 0);
        assert_eq!(parse_time("2026-12-25T01:24:11.830Z"), 1_798_161_851_830);
        assert_eq!(date(1_798_161_851_830), "2026-12-25");
        assert_eq!(date(parse_time("2024-02-29T23:59:59Z")), "2024-02-29");
        assert_eq!(parse_time("yesterday"), 0);
    }

    #[test]
    fn cuts_never_split_a_character() {
        let text = "ğüşiöç ".repeat(200);
        assert!(chunks(&text, 100).iter().all(|c| c.len() <= 100));
        assert!(clip(&text, 50).chars().count() <= 53);
        assert!(one_line(&text, 20).chars().count() <= 20);
    }

    #[test]
    fn strips_only_closed_blocks() {
        assert_eq!(strip_blocks("a<x>b</x>c<x>d</x>", "x"), "ac");
        assert_eq!(strip_blocks("a<x>b", "x"), "a<x>b");
        assert_eq!(strip_blocks("<xy>b</xy>", "x"), "<xy>b</xy>");
    }
}
