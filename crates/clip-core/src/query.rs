//! Search syntax: words, `tag:`, `kind:`, `app:`, `is:kept` and plain-English dates.
//! Quotes turn any of it back into ordinary words.
use chrono::{DateTime, Datelike, Days, Local, Months, NaiveDate, NaiveTime, TimeZone};
use rusqlite::types::Value;

#[derive(Default)]
pub struct Query {
    words: Vec<String>,
    clauses: Vec<String>,
    values: Vec<Value>,
}

struct Token {
    text: String,
    quoted: bool,
}

fn tokens(input: &str) -> Vec<Token> {
    let mut out = Vec::new();
    let mut text = String::new();
    let (mut inside, mut quoted) = (false, false);
    for c in input.chars() {
        match c {
            '"' => {
                // tag:"two words" stays a filter. Only a leading quote makes plain words.
                quoted |= text.is_empty();
                inside = !inside;
            }
            c if c.is_whitespace() && !inside => {
                if !text.is_empty() {
                    out.push(Token {
                        text: std::mem::take(&mut text),
                        quoted,
                    });
                }
                quoted = false;
            }
            c => text.push(c),
        }
    }
    if !text.is_empty() {
        out.push(Token { text, quoted });
    }
    out
}

fn month(name: &str) -> Option<u32> {
    const MONTHS: [&str; 12] = [
        "january",
        "february",
        "march",
        "april",
        "may",
        "june",
        "july",
        "august",
        "september",
        "october",
        "november",
        "december",
    ];
    let position = MONTHS
        .iter()
        .position(|month| *month == name || (name.len() == 3 && month.starts_with(name)))?;
    Some(position as u32 + 1)
}

/// The days a phrase covers, end excluded, and how many words it used.
fn dates(words: &[&str], today: NaiveDate) -> Option<(NaiveDate, NaiveDate, usize)> {
    let day = |start: NaiveDate, used| Some((start, start + Days::new(1), used));
    let monday = today - Days::new(u64::from(today.weekday().num_days_from_monday()));
    let first = today.with_day(1)?;
    match words {
        ["today", ..] => return day(today, 1),
        ["yesterday", ..] => return day(today - Days::new(1), 1),
        ["this", "week", ..] => return Some((monday, monday + Days::new(7), 2)),
        ["last", "week", ..] => return Some((monday - Days::new(7), monday, 2)),
        ["this", "month", ..] => return Some((first, first + Months::new(1), 2)),
        ["last", "month", ..] => return Some((first - Months::new(1), first, 2)),
        _ => {}
    }
    let word = words.first()?;
    if let Ok(date) = NaiveDate::parse_from_str(word, "%Y-%m-%d") {
        return day(date, 1);
    }
    let month = month(word)?;
    let number = words
        .get(1)?
        .trim_end_matches(|c: char| !c.is_ascii_digit());
    let number: u32 = number.parse().ok()?;
    let date = NaiveDate::from_ymd_opt(today.year(), month, number)?;
    // "December 30" typed in January means the one that already happened.
    let date = if date > today {
        NaiveDate::from_ymd_opt(today.year() - 1, month, number)?
    } else {
        date
    };
    day(date, 2)
}

fn millis(date: NaiveDate) -> i64 {
    let midnight = date.and_time(NaiveTime::MIN);
    Local.from_local_datetime(&midnight).earliest().map_or_else(
        || midnight.and_utc().timestamp_millis(),
        |t| t.timestamp_millis(),
    )
}

impl Query {
    pub fn parse(input: &str, now: DateTime<Local>) -> Self {
        let mut query = Self::default();
        let tokens = tokens(input);
        let lower: Vec<String> = tokens.iter().map(|t| t.text.to_lowercase()).collect();
        let mut i = 0;
        while i < tokens.len() {
            if tokens[i].quoted {
                query.words(&tokens[i].text);
                i += 1;
                continue;
            }
            let phrase: Vec<&str> = (i..tokens.len().min(i + 2))
                .take_while(|j| !tokens[*j].quoted)
                .map(|j| lower[j].as_str())
                .collect();
            if let Some((start, end, used)) = dates(&phrase, now.date_naive()) {
                query
                    .clauses
                    .push("((created >= ? AND created < ?) OR (used >= ? AND used < ?))".into());
                for value in [start, end, start, end] {
                    query.values.push(Value::Integer(millis(value)));
                }
                i += used;
                continue;
            }
            if !query.filter(&lower[i]) {
                query.words(&tokens[i].text);
            }
            i += 1;
        }
        query
    }

    fn words(&mut self, text: &str) {
        self.words.extend(
            text.split(|c: char| !c.is_alphanumeric())
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
        );
    }

    fn filter(&mut self, token: &str) -> bool {
        let Some((name, value)) = token.split_once(':') else {
            return false;
        };
        let text = || Value::Text(value.to_owned());
        match (name, value) {
            ("tag" | "kind" | "type" | "app" | "is", "") => {} // Still being typed.
            ("tag", _) => {
                self.clauses.push(
                    "EXISTS (SELECT 1 FROM json_each(items.metadata,'$.tags') AS t
                        WHERE substr(lower(t.value),1,length(?))=?)"
                        .into(),
                );
                self.values.extend([text(), text()]);
            }
            ("app", _) => {
                self.clauses.push(
                    "instr(lower(ifnull(json_extract(metadata,'$.source_app'),'')),?)>0".into(),
                );
                self.values.push(text());
            }
            ("kind" | "type", "link" | "links") => self.clauses.push("link=1".into()),
            ("kind" | "type", _) => {
                let kind = match value.trim_end_matches('s') {
                    "text" => "Text",
                    "image" | "picture" | "screenshot" => "Image",
                    "file" => "File",
                    _ => return false,
                };
                self.clauses
                    .push("lower(json_extract(metadata,'$.kind'))=lower(?)".into());
                self.values.push(Value::Text(kind.into()));
            }
            ("is", "kept" | "pinned") => self.clauses.push("kept=1".into()),
            ("is", "secret") => self
                .clauses
                .push("json_extract(metadata,'$.is_secret')=1".into()),
            _ => return false,
        }
        true
    }

    /// The WHERE conditions and their values.
    pub fn sql(mut self) -> (String, Vec<Value>) {
        if !self.words.is_empty() {
            let terms: Vec<String> = self.words.iter().map(|w| format!("\"{w}\"*")).collect();
            self.clauses
                .push("id IN (SELECT id FROM search WHERE search MATCH ?)".into());
            self.values.push(Value::Text(terms.join(" AND ")));
        }
        self.clauses.push("1".into());
        (self.clauses.join(" AND "), self.values)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_cover_the_right_days() {
        let date = |y, m, d| NaiveDate::from_ymd_opt(y, m, d).unwrap();
        let today = date(2026, 1, 7); // Wednesday
        let range = |words: &[&str]| dates(words, today);
        assert_eq!(range(&["today"]), Some((today, date(2026, 1, 8), 1)));
        assert_eq!(
            range(&["last", "week"]),
            Some((date(2025, 12, 29), date(2026, 1, 5), 2))
        );
        assert_eq!(
            range(&["last", "month"]),
            Some((date(2025, 12, 1), date(2026, 1, 1), 2))
        );
        assert_eq!(
            range(&["june", "20th"]),
            Some((date(2025, 6, 20), date(2025, 6, 21), 2))
        );
        assert_eq!(
            range(&["2026-01-02"]),
            Some((date(2026, 1, 2), date(2026, 1, 3), 1))
        );
        for words in [
            &["may"][..],
            &["june", "bug"],
            &["last", "supper"],
            &["feb", "31"],
        ] {
            assert_eq!(range(words), None, "{words:?}");
        }
    }
}
