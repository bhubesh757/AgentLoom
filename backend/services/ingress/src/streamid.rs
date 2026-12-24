//! Valkey stream ids (`<ms>-<seq>`): parsing and ordering for SSE resume and de-duplication.

use std::fmt;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct StreamId {
    pub ms: u64,
    pub seq: u64,
}

impl StreamId {
    pub const ZERO: StreamId = StreamId { ms: 0, seq: 0 };

    /// Accepts `ms-seq` or a bare `ms` (seq 0), as Valkey does. Anything else is `None`.
    pub fn parse(s: &str) -> Option<Self> {
        let num = |p: &str| {
            (!p.is_empty() && p.bytes().all(|c| c.is_ascii_digit()))
                .then(|| p.parse::<u64>().ok())
                .flatten()
        };
        match s.split_once('-') {
            Some((ms, seq)) => Some(Self {
                ms: num(ms)?,
                seq: num(seq)?,
            }),
            None => Some(Self {
                ms: num(s)?,
                seq: 0,
            }),
        }
    }
}

impl fmt::Display for StreamId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}-{}", self.ms, self.seq)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_orders() {
        let a = StreamId::parse("1700000000000-0").unwrap();
        let b = StreamId::parse("1700000000000-1").unwrap();
        let c = StreamId::parse("1700000000001").unwrap();
        assert!(a < b && b < c);
        assert_eq!(
            c,
            StreamId {
                ms: 1_700_000_000_001,
                seq: 0
            }
        );
        assert_eq!(b.to_string(), "1700000000000-1");
        assert_eq!(StreamId::parse("0"), Some(StreamId::ZERO));
    }

    #[test]
    fn rejects_garbage() {
        for bad in [
            "",
            "-",
            "1-",
            "-1",
            "a-1",
            "1-b",
            "1-2-3",
            " 1-2",
            "$",
            "+",
            "99999999999999999999-0",
        ] {
            assert_eq!(StreamId::parse(bad), None, "{bad:?}");
        }
    }
}
