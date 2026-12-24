//! Secret detection. `apps/mobile/src/format.ts` ports these rules, and both are tested
//! against `secret-cases.json`. Change them together.
use regex::Regex;
use std::sync::LazyLock;

static KNOWN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b|\b(?:cs(?:key|dev)_[a-f0-9]{64}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{35}|xox[baprs]-[A-Za-z0-9-]{10,})\b|\b(?:password|passphrase|passwd|pwd)\s*[:=]\s*\S").unwrap()
});
/// "secret", "token" and "api key" are ordinary words, so their value must look like a credential.
static LABELLED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)(?:\b|_)(?:api[_ -]?key|secret|token)["']?\s*[:=]\s*["']?([A-Za-z0-9_+/=.-]{8,})"#,
    )
    .unwrap()
});
/// Links that carry a credential: a password before the host, a sensitive parameter, a webhook.
static SECRET_URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)://[^\s/@:]*:[^\s/@]+@|[?&#;](?:[a-z0-9_-]*(?:token|secret|signature|password|passwd|api[_-]?key)|key|sig|auth|pwd)=[^&#\s]{8,}|hooks\.slack\.com/services/|/api/webhooks/[0-9]+/").unwrap()
});
static URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\b(?:[a-z][a-z0-9+.-]*://|www\.)[^\s<>"'`]+"#).unwrap());
static TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[A-Za-z0-9_+/=-]{24,}").unwrap());
static CARD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[0-9](?:[ -]?[0-9])+").unwrap());

pub fn is_secret(text: &str) -> bool {
    if KNOWN.is_match(text)
        || SECRET_URL.is_match(text)
        || LABELLED
            .captures_iter(text)
            .any(|m| m[1].bytes().any(|b| b.is_ascii_digit()))
    {
        return true;
    }
    // IDs inside ordinary links look random but are not credentials.
    let text = URL.replace_all(text, " ");
    TOKEN.find_iter(&text).any(|m| looks_random(m.as_str()))
        || CARD.find_iter(&text).any(|m| is_card(m.as_str()))
}

/// High entropy, and switching between lower case, upper case and digits far more often
/// than words, file paths and slugs do.
fn looks_random(token: &str) -> bool {
    let bytes = token.as_bytes();
    if !bytes.iter().any(u8::is_ascii_digit) || !bytes.iter().any(u8::is_ascii_alphabetic) {
        return false;
    }
    let mut counts = [0; 128];
    for byte in bytes {
        counts[*byte as usize] += 1;
    }
    let entropy: f64 = counts
        .into_iter()
        .filter(|&n| n > 0)
        .map(|n| {
            let p = n as f64 / bytes.len() as f64;
            -p * p.log2()
        })
        .sum();
    let classes: Vec<u8> = bytes
        .iter()
        .filter(|b| b.is_ascii_alphanumeric())
        .map(|b| u8::from(b.is_ascii_digit()) * 2 + u8::from(b.is_ascii_uppercase()))
        .collect();
    let switches = classes.windows(2).filter(|pair| pair[0] != pair[1]).count();
    entropy >= 4.2 && switches * 10 >= classes.len() * 3
}

fn is_card(text: &str) -> bool {
    let digits: Vec<_> = text
        .bytes()
        .filter(u8::is_ascii_digit)
        .map(|b| b - b'0')
        .collect();
    (13..=19).contains(&digits.len())
        && digits.iter().any(|&n| n != digits[0])
        && digits
            .iter()
            .rev()
            .enumerate()
            .map(|(i, &n)| {
                if i % 2 == 0 {
                    u32::from(n)
                } else {
                    u32::from(n * 2 - if n > 4 { 9 } else { 0 })
                }
            })
            .sum::<u32>()
            % 10
            == 0
}

#[cfg(test)]
mod tests {
    use super::is_secret;

    #[derive(serde::Deserialize)]
    struct Cases {
        secret: Vec<String>,
        plain: Vec<String>,
    }

    #[test]
    fn matches_shared_cases() {
        let cases: Cases = serde_json::from_str(include_str!("../secret-cases.json")).unwrap();
        for sample in &cases.secret {
            assert!(is_secret(sample), "missed: {sample}");
        }
        for sample in &cases.plain {
            assert!(!is_secret(sample), "false alarm: {sample}");
        }
    }
}
