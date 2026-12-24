//! Text tools: word count, slugify, case convert, truncate.

use super::{Handler, Mode, Risk, ToolDef, ToolResult, bad, obj, opt_b, opt_i, opt_s, s};
use regex::Regex;
use serde_json::{Value, json};
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

const MAX_TEXT: usize = 200_000;

static RE_SENTENCE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"[^.!?]+(?:[.!?]+["')\]]*|$)"#).expect("valid"));
static RE_PARA: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n\s*\n").expect("valid"));
static RE_LOWER_UPPER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"([a-z0-9])([A-Z])").expect("valid"));
static RE_ACRONYM: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"([A-Z]+)([A-Z][a-z])").expect("valid"));
static RE_NON_WORD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[^\p{L}\p{N}]+").expect("valid"));

pub fn defs() -> Vec<ToolDef> {
    vec![
        ToolDef {
            id: "text-word-count",
            name: "Word Count",
            description: "Counts words, characters, sentences and paragraphs and estimates reading time. Use it to check text length limits or size a document before summarizing.",
            category: "text",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({ "text": { "type": "string", "maxLength": MAX_TEXT, "description": "Text to analyse" } }),
                &["text"],
            ),
            redact_output: true,
            handler: Handler::Sync(word_count),
        },
        ToolDef {
            id: "text-slugify",
            name: "Slugify",
            description: "Turns a title into a URL-safe lowercase slug (accents removed, words joined by a separator). Use it to create file names, branch names or URL paths.",
            category: "text",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({
                    "text": { "type": "string", "minLength": 1, "maxLength": 10000, "description": "Text to slugify" },
                    "separator": { "type": "string", "maxLength": 3, "default": "-", "description": "Word separator" },
                    "maxLength": { "type": "integer", "minimum": 0, "description": "Optional maximum length" }
                }),
                &["text"],
            ),
            redact_output: true,
            handler: Handler::Sync(slugify),
        },
        ToolDef {
            id: "text-case-convert",
            name: "Case Converter",
            description: "Converts text between camelCase, PascalCase, snake_case, kebab-case, CONSTANT_CASE, Title Case, upper and lower case. Use it when generating identifiers, config keys or headings.",
            category: "text",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({
                    "text": { "type": "string", "minLength": 1, "maxLength": 50000, "description": "Text to convert" },
                    "to": { "type": "string", "enum": ["camel","pascal","snake","kebab","constant","title","sentence","upper","lower"], "description": "Target case" }
                }),
                &["text", "to"],
            ),
            redact_output: true,
            handler: Handler::Sync(case_convert),
        },
        ToolDef {
            id: "text-truncate",
            name: "Truncate Text",
            description: "Shortens text to a maximum length, optionally on a word boundary, adding an ellipsis. Use it to fit text into notification, title or column limits.",
            category: "text",
            risk: Risk::Low,
            mode: Mode::Native,
            input_schema: obj(
                json!({
                    "text": { "type": "string", "maxLength": MAX_TEXT, "description": "Text to truncate" },
                    "maxLength": { "type": "integer", "minimum": 0, "description": "Maximum length including the ellipsis" },
                    "ellipsis": { "type": "string", "maxLength": 10, "default": "…", "description": "Suffix to add when truncated" },
                    "wordBoundary": { "type": "boolean", "default": true, "description": "Cut at the last whole word" }
                }),
                &["text", "maxLength"],
            ),
            redact_output: true,
            handler: Handler::Sync(truncate),
        },
    ]
}

fn word_count(a: &Value) -> ToolResult {
    let text = s(a, "text");
    let words = text.split_whitespace().count();
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let sentences = RE_SENTENCE
        .find_iter(&flat)
        .filter(|m| !m.as_str().trim().is_empty())
        .count();
    let paragraphs = RE_PARA.split(text).filter(|p| !p.trim().is_empty()).count();
    Ok(json!({
        "words": words,
        "characters": text.chars().count(),
        "charactersNoSpaces": text.chars().filter(|c| !c.is_whitespace()).count(),
        "sentences": sentences,
        "paragraphs": paragraphs,
        "readingTimeMinutes": if words == 0 { 0 } else { words.div_ceil(200).max(1) },
    }))
}

fn slugify(a: &Value) -> ToolResult {
    let sep = opt_s(a, "separator").unwrap_or("-");
    let max_len = usize::try_from(opt_i(a, "maxLength", 0)).unwrap_or(0);
    let ascii: String = s(a, "text")
        .nfkd()
        .filter(|c| !('\u{0300}'..='\u{036f}').contains(c))
        .collect::<String>()
        .to_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_lowercase() || c.is_ascii_digit() {
                c
            } else {
                ' '
            }
        })
        .collect();
    let mut slug = ascii.split_whitespace().collect::<Vec<_>>().join(sep);
    if max_len > 0 && slug.len() > max_len {
        slug.truncate(max_len);
        while !sep.is_empty() && slug.ends_with(sep) {
            slug.truncate(slug.len() - sep.len());
        }
    }
    Ok(json!({ "slug": slug }))
}

pub(crate) fn split_words(text: &str) -> Vec<String> {
    let a = RE_LOWER_UPPER.replace_all(text, "$1 $2");
    let b = RE_ACRONYM.replace_all(&a, "$1 $2");
    RE_NON_WORD
        .split(&b)
        .filter(|w| !w.is_empty())
        .map(str::to_lowercase)
        .collect()
}

fn cap(w: &str) -> String {
    let mut c = w.chars();
    match c.next() {
        Some(f) => f.to_uppercase().chain(c).collect(),
        None => String::new(),
    }
}

fn case_convert(a: &Value) -> ToolResult {
    let text = s(a, "text");
    let words = split_words(text);
    let result = match s(a, "to") {
        "camel" => words
            .iter()
            .enumerate()
            .map(|(i, w)| if i == 0 { w.clone() } else { cap(w) })
            .collect(),
        "pascal" => words.iter().map(|w| cap(w)).collect(),
        "snake" => words.join("_"),
        "kebab" => words.join("-"),
        "constant" => words.join("_").to_uppercase(),
        "title" => words.iter().map(|w| cap(w)).collect::<Vec<_>>().join(" "),
        "sentence" => cap(&words.join(" ")),
        "upper" => text.to_uppercase(),
        "lower" => text.to_lowercase(),
        other => return bad(format!("unknown case {other:?}")),
    };
    Ok(json!({ "result": result }))
}

fn truncate(a: &Value) -> ToolResult {
    let text = s(a, "text");
    let chars: Vec<char> = text.chars().collect();
    let max = usize::try_from(opt_i(a, "maxLength", 0)).unwrap_or(0);
    let ellipsis = opt_s(a, "ellipsis").unwrap_or("…");
    let word_boundary = opt_b(a, "wordBoundary", true);
    if chars.len() <= max {
        return Ok(json!({ "text": text, "truncated": false, "originalLength": chars.len() }));
    }
    let budget = max.saturating_sub(ellipsis.chars().count());
    let mut cut: String = chars[..budget].iter().collect();
    if word_boundary && chars.get(budget) != Some(&' ') {
        if let Some(sp) = cut.rfind(' ').filter(|&i| i > 0) {
            cut.truncate(sp);
        }
    }
    Ok(
        json!({ "text": format!("{}{}", cut.trim_end(), ellipsis), "truncated": true, "originalLength": chars.len() }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn word_count_matches_frontend_examples() {
        let r = word_count(&json!({"text": "Hello world. This is AgentLoom."})).unwrap();
        assert_eq!(
            r,
            json!({"words":5,"characters":31,"charactersNoSpaces":27,"sentences":2,"paragraphs":1,"readingTimeMinutes":1})
        );
        let r = word_count(&json!({"text": "One para.\n\nSecond para here!"})).unwrap();
        assert_eq!(r["paragraphs"], 2);
        assert_eq!(r["sentences"], 2);
        assert_eq!(
            word_count(&json!({"text": ""})).unwrap()["readingTimeMinutes"],
            0
        );
    }

    #[test]
    fn slugify_examples() {
        assert_eq!(
            slugify(&json!({"text": "Hello, World! Café Ünïcode 2026"})).unwrap()["slug"],
            "hello-world-cafe-unicode-2026"
        );
        assert_eq!(
            slugify(&json!({"text": "Fix: DB pool exhausted", "separator": "_"})).unwrap()["slug"],
            "fix_db_pool_exhausted"
        );
        assert_eq!(
            slugify(&json!({"text": "aaa bbb ccc", "maxLength": 4})).unwrap()["slug"],
            "aaa"
        );
    }

    #[test]
    fn case_examples() {
        let c = |t: &str, to: &str| {
            case_convert(&json!({"text": t, "to": to})).unwrap()["result"].clone()
        };
        assert_eq!(c("hello world-fooBar", "camel"), "helloWorldFooBar");
        assert_eq!(c("userIDToken", "snake"), "user_id_token");
        assert_eq!(c("max retry count", "constant"), "MAX_RETRY_COUNT");
        assert_eq!(c("the quick brown fox", "title"), "The Quick Brown Fox");
        assert_eq!(c("Some Thing", "kebab"), "some-thing");
    }

    #[test]
    fn truncate_examples() {
        let t = |v: Value| truncate(&v).unwrap();
        assert_eq!(
            t(json!({"text": "The quick brown fox jumps", "maxLength": 15}))["text"],
            "The quick…"
        );
        assert_eq!(
            t(json!({"text": "Short", "maxLength": 15}))["truncated"],
            false
        );
        assert_eq!(
            t(
                json!({"text": "abcdefghij", "maxLength": 6, "ellipsis": "...", "wordBoundary": false})
            )["text"],
            "abc..."
        );
    }
}
