//! Date/time tools: now, time-zone convert (IANA zones via chrono-tz).

use super::{Handler, Mode, Risk, ToolDef, ToolResult, bad, obj, opt_s, s};
use chrono::{
    DateTime, Datelike, LocalResult, NaiveDateTime, Offset, SecondsFormat, TimeZone, Utc,
};
use chrono_tz::Tz;
use serde_json::{Value, json};

pub fn defs() -> Vec<ToolDef> {
    vec![
        ToolDef {
            id: "datetime-now",
            name: "Current Date & Time",
            description: "Returns the current date and time (or a fixed `now` for reproducible runs) in UTC and in a chosen IANA time zone, with weekday and UTC offset. Use it whenever an answer depends on today's date or the local time somewhere.",
            category: "datetime",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({
                    "timezone": { "type": "string", "default": "UTC", "maxLength": 64, "description": "IANA time zone, e.g. Asia/Kolkata" },
                    "now": { "type": "string", "maxLength": 64, "description": "Optional fixed ISO instant to use instead of the clock" }
                }),
                &[],
            ),
            redact_output: false,
            handler: Handler::Sync(now),
        },
        ToolDef {
            id: "datetime-timezone-convert",
            name: "Time Zone Convert",
            description: "Converts a time to another IANA time zone; a wall-clock time without offset is read in the `from` zone. Use it to schedule meetings across regions or read logs in local time.",
            category: "datetime",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({
                    "date": { "type": "string", "minLength": 1, "maxLength": 64, "description": "ISO timestamp, or wall time \"YYYY-MM-DD HH:mm\" when `from` is given" },
                    "to": { "type": "string", "minLength": 1, "maxLength": 64, "description": "Target IANA time zone" },
                    "from": { "type": "string", "maxLength": 64, "default": "UTC", "description": "Source IANA time zone for wall-clock input" }
                }),
                &["date", "to"],
            ),
            redact_output: false,
            handler: Handler::Sync(tz_convert),
        },
    ]
}

fn zone(name: &str, field: &str) -> Result<Tz, String> {
    name.parse::<Tz>()
        .map_err(|_| format!("\"{field}\" is not a known IANA time zone: {name:?}"))
}

fn fmt_offset(secs: i32) -> String {
    let sign = if secs < 0 { '-' } else { '+' };
    let a = secs.unsigned_abs();
    format!("{sign}{:02}:{:02}", a / 3600, (a % 3600) / 60)
}

fn describe(t: DateTime<Utc>, tz: Tz) -> Value {
    let local = t.with_timezone(&tz);
    let off = local.offset().fix().local_minus_utc();
    let l = local.format("%Y-%m-%d %H:%M:%S").to_string();
    json!({
        "iso": t.to_rfc3339_opts(SecondsFormat::Millis, true),
        "epochMs": t.timestamp_millis(),
        "timezone": tz.name(),
        "local": l,
        "date": &l[..10],
        "time": &l[11..],
        "weekday": local.weekday().to_string(),
        "offset": fmt_offset(off),
    })
}

fn weekday_full(v: &mut Value) {
    let full = match v["weekday"].as_str().unwrap_or("") {
        "Mon" => "Monday",
        "Tue" => "Tuesday",
        "Wed" => "Wednesday",
        "Thu" => "Thursday",
        "Fri" => "Friday",
        "Sat" => "Saturday",
        _ => "Sunday",
    };
    v["weekday"] = json!(full);
}

fn parse_instant(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s.trim())
        .ok()
        .map(|d| d.with_timezone(&Utc))
}

fn now(a: &Value) -> ToolResult {
    let tz = zone(opt_s(a, "timezone").unwrap_or("UTC"), "timezone").or_else(bad)?;
    let t = match opt_s(a, "now") {
        Some(n) => match parse_instant(n) {
            Some(t) => t,
            None => {
                return bad(
                    "\"now\" must be an ISO 8601 instant with offset, e.g. 2026-12-20T06:30:00Z",
                );
            }
        },
        None => Utc::now(),
    };
    let mut v = describe(t, tz);
    weekday_full(&mut v);
    Ok(v)
}

fn parse_wall(s: &str) -> Option<NaiveDateTime> {
    let s = s.trim().replace('T', " ");
    for f in [
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
    ] {
        if let Ok(d) = NaiveDateTime::parse_from_str(&s, f) {
            return Some(d);
        }
    }
    chrono::NaiveDate::parse_from_str(&s, "%Y-%m-%d")
        .ok()
        .and_then(|d| d.and_hms_opt(0, 0, 0))
}

fn tz_convert(a: &Value) -> ToolResult {
    let to = zone(s(a, "to"), "to").or_else(bad)?;
    let from = zone(opt_s(a, "from").unwrap_or("UTC"), "from").or_else(bad)?;
    let date = s(a, "date");
    let t = match parse_instant(date) {
        Some(t) => t,
        None => match parse_wall(date) {
            Some(w) => match from.from_local_datetime(&w) {
                LocalResult::Single(d) => d.with_timezone(&Utc),
                LocalResult::Ambiguous(d, _) => d.with_timezone(&Utc),
                LocalResult::None => {
                    return bad(format!(
                        "{date:?} does not exist in {} (DST gap)",
                        from.name()
                    ));
                }
            },
            None => return bad("\"date\" must be an ISO timestamp or \"YYYY-MM-DD HH:mm\""),
        },
    };
    let d = describe(t, to);
    Ok(
        json!({ "utc": d["iso"], "local": d["local"], "timezone": d["timezone"], "offset": d["offset"] }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn now_fixed() {
        let r = now(&json!({"timezone": "Asia/Kolkata", "now": "2026-12-20T06:30:00Z"})).unwrap();
        assert_eq!(
            r,
            json!({"iso":"2026-12-20T06:30:00.000Z","epochMs":1797748200000i64,"timezone":"Asia/Kolkata","local":"2026-12-20 12:00:00","date":"2026-12-20","time":"12:00:00","weekday":"Sunday","offset":"+05:30"})
        );
        assert!(now(&json!({"timezone": "Mars/Base"})).is_err());
        assert!(
            now(&json!({})).unwrap()["iso"]
                .as_str()
                .unwrap()
                .ends_with('Z')
        );
    }

    #[test]
    fn convert_examples() {
        let r = tz_convert(
            &json!({"date": "2026-12-20 09:00", "from": "America/New_York", "to": "Asia/Kolkata"}),
        )
        .unwrap();
        assert_eq!(
            r,
            json!({"utc":"2026-12-20T14:00:00.000Z","local":"2026-12-20 19:30:00","timezone":"Asia/Kolkata","offset":"+05:30"})
        );
        let r =
            tz_convert(&json!({"date": "2026-06-01T12:00:00Z", "to": "Europe/London"})).unwrap();
        assert_eq!(r["local"], "2026-06-01 13:00:00");
        assert_eq!(r["offset"], "+01:00");
        assert!(
            tz_convert(
                &json!({"date": "2026-03-08 02:30", "from": "America/New_York", "to": "UTC"})
            )
            .is_err()
        );
        assert!(tz_convert(&json!({"date": "yesterday", "to": "UTC"})).is_err());
    }
}
