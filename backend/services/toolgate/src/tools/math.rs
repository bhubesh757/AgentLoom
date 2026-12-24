//! Safe arithmetic evaluator (recursive descent, no eval). Grammar:
//!   expr   := term (('+'|'-') term)*
//!   term   := unary (('*'|'/'|'%') unary)*
//!   unary  := '-' unary | '+' unary | power
//!   power  := atom ('^' unary)?          (right-assoc; -2^2 = -4)
//!   atom   := number | const | ident '(' args ')' | '(' expr ')'

use super::{Handler, Mode, Risk, ToolDef, ToolResult, bad, num, obj, s};
use serde_json::{Value, json};

const MAX_DEPTH: usize = 64;

pub fn defs() -> Vec<ToolDef> {
    vec![ToolDef {
        id: "math-calculate",
        name: "Calculator",
        description: "Safely evaluates an arithmetic expression with + - * / % ^, parentheses, unary minus, constants pi/e and functions sqrt, abs, min, max, round, floor, ceil, log (natural, or log(x, base)), log10, exp, sin, cos, tan, pow. Use it whenever an answer needs exact arithmetic instead of mental math.",
        category: "math",
        risk: Risk::Low,
        mode: Mode::Native,
        input_schema: obj(
            json!({ "expression": { "type": "string", "minLength": 1, "maxLength": 1000, "description": "Expression, e.g. \"(2 + 3) * 4 ^ 2\"" } }),
            &["expression"],
        ),
        redact_output: false,
        handler: Handler::Sync(calculate),
    }]
}

fn calculate(a: &Value) -> ToolResult {
    let expr = s(a, "expression");
    match evaluate(expr) {
        Ok(v) => {
            // Round to 15 significant digits so 0.1 + 0.2 = 0.3.
            let r: f64 = format!("{v:.14e}").parse().unwrap_or(v);
            Ok(json!({ "expression": expr, "result": num(r) }))
        }
        Err(e) => bad(e),
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Num(f64),
    Ident(String),
    Op(char),
}

fn lex(src: &str) -> Result<Vec<Tok>, String> {
    let c: Vec<char> = src.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < c.len() {
        let ch = c[i];
        if ch.is_whitespace() {
            i += 1;
        } else if ch.is_ascii_digit() || ch == '.' {
            let st = i;
            while i < c.len() && (c[i].is_ascii_digit() || c[i] == '.') {
                i += 1;
            }
            if i < c.len() && (c[i] == 'e' || c[i] == 'E') {
                let mut j = i + 1;
                if j < c.len() && (c[j] == '+' || c[j] == '-') {
                    j += 1;
                }
                if j < c.len() && c[j].is_ascii_digit() {
                    i = j;
                    while i < c.len() && c[i].is_ascii_digit() {
                        i += 1;
                    }
                }
            }
            let t: String = c[st..i].iter().collect();
            out.push(Tok::Num(
                t.parse().map_err(|_| format!("bad number {t:?}"))?,
            ));
        } else if ch.is_ascii_alphabetic() || ch == '_' {
            let st = i;
            while i < c.len() && (c[i].is_ascii_alphanumeric() || c[i] == '_') {
                i += 1;
            }
            out.push(Tok::Ident(
                c[st..i].iter().collect::<String>().to_ascii_lowercase(),
            ));
        } else if "+-*/%^(),".contains(ch) {
            out.push(Tok::Op(ch));
            i += 1;
        } else {
            return Err(format!("unexpected character {ch:?} at {i}"));
        }
    }
    Ok(out)
}

struct P {
    t: Vec<Tok>,
    i: usize,
    depth: usize,
}

impl P {
    fn peek(&self) -> Option<&Tok> {
        self.t.get(self.i)
    }
    fn eat(&mut self, op: char) -> bool {
        if self.peek() == Some(&Tok::Op(op)) {
            self.i += 1;
            true
        } else {
            false
        }
    }
    fn enter(&mut self) -> Result<(), String> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            Err("expression is nested too deeply".into())
        } else {
            Ok(())
        }
    }
    fn expr(&mut self) -> Result<f64, String> {
        self.enter()?;
        let mut v = self.term()?;
        loop {
            if self.eat('+') {
                v += self.term()?;
            } else if self.eat('-') {
                v -= self.term()?;
            } else {
                break;
            }
        }
        self.depth -= 1;
        Ok(v)
    }
    fn term(&mut self) -> Result<f64, String> {
        let mut v = self.unary()?;
        loop {
            if self.eat('*') {
                v *= self.unary()?;
            } else if self.eat('/') {
                let d = self.unary()?;
                if d == 0.0 {
                    return Err("division by zero".into());
                }
                v /= d;
            } else if self.eat('%') {
                let d = self.unary()?;
                if d == 0.0 {
                    return Err("modulo by zero".into());
                }
                v %= d;
            } else {
                break;
            }
        }
        Ok(v)
    }
    fn unary(&mut self) -> Result<f64, String> {
        self.enter()?;
        let v = if self.eat('-') {
            -self.unary()?
        } else if self.eat('+') {
            self.unary()?
        } else {
            self.power()?
        };
        self.depth -= 1;
        Ok(v)
    }
    fn power(&mut self) -> Result<f64, String> {
        let base = self.atom()?;
        if self.eat('^') {
            let exp = self.unary()?;
            return Ok(base.powf(exp));
        }
        Ok(base)
    }
    fn atom(&mut self) -> Result<f64, String> {
        match self.peek().cloned() {
            Some(Tok::Num(n)) => {
                self.i += 1;
                Ok(n)
            }
            Some(Tok::Op('(')) => {
                self.i += 1;
                let v = self.expr()?;
                if !self.eat(')') {
                    return Err("missing )".into());
                }
                Ok(v)
            }
            Some(Tok::Ident(name)) => {
                self.i += 1;
                if !self.eat('(') {
                    return match name.as_str() {
                        "pi" => Ok(std::f64::consts::PI),
                        "e" => Ok(std::f64::consts::E),
                        _ => Err(format!("unknown name {name:?}")),
                    };
                }
                let mut args = Vec::new();
                if !self.eat(')') {
                    loop {
                        args.push(self.expr()?);
                        if self.eat(')') {
                            break;
                        }
                        if !self.eat(',') {
                            return Err(format!("expected , or ) in {name}()"));
                        }
                    }
                }
                call(&name, &args)
            }
            Some(t) => Err(format!("unexpected token {t:?}")),
            None => Err("unexpected end of expression".into()),
        }
    }
}

fn call(name: &str, a: &[f64]) -> Result<f64, String> {
    let one = |f: fn(f64) -> f64| -> Result<f64, String> {
        if a.len() == 1 {
            Ok(f(a[0]))
        } else {
            Err(format!("{name}() takes 1 argument"))
        }
    };
    match name {
        "sqrt" => {
            if a.len() == 1 && a[0] < 0.0 {
                return Err("sqrt of a negative number".into());
            }
            one(f64::sqrt)
        }
        "abs" => one(f64::abs),
        "floor" => one(f64::floor),
        "ceil" => one(f64::ceil),
        "exp" => one(f64::exp),
        "sin" => one(f64::sin),
        "cos" => one(f64::cos),
        "tan" => one(f64::tan),
        "log10" => one(f64::log10),
        "log" => match a {
            [x] => Ok(x.ln()),
            [x, b] => Ok(x.ln() / b.ln()),
            _ => Err("log() takes 1 or 2 arguments".into()),
        },
        "pow" => match a {
            [x, y] => Ok(x.powf(*y)),
            _ => Err("pow() takes 2 arguments".into()),
        },
        "round" => match a {
            [x] => Ok(x.round()),
            [x, d] if (0.0..=15.0).contains(d) => {
                let m = 10f64.powi(*d as i32);
                Ok((x * m).round() / m)
            }
            _ => Err("round() takes (x) or (x, digits 0-15)".into()),
        },
        "min" | "max" => {
            if a.is_empty() {
                return Err(format!("{name}() needs at least 1 argument"));
            }
            Ok(a.iter()
                .copied()
                .fold(a[0], if name == "min" { f64::min } else { f64::max }))
        }
        _ => Err(format!("unknown function {name:?}")),
    }
}

/// Evaluate an expression. Errors are user-facing messages.
pub fn evaluate(src: &str) -> Result<f64, String> {
    let t = lex(src)?;
    if t.is_empty() {
        return Err("empty expression".into());
    }
    let mut p = P { t, i: 0, depth: 0 };
    let v = p.expr()?;
    if p.i != p.t.len() {
        return Err(format!("unexpected token {:?}", p.t[p.i]));
    }
    if !v.is_finite() {
        return Err("result is not a finite number".into());
    }
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(e: &str) -> Value {
        calculate(&json!({"expression": e})).unwrap()["result"].clone()
    }

    #[test]
    fn frontend_examples() {
        assert_eq!(r("2 + 3 * 4"), json!(14));
        assert_eq!(r("(2 + 3) * 4 ^ 2"), json!(80));
        assert_eq!(r("-2 ^ 2 + sqrt(16) + max(1, 7, 3)"), json!(7));
        assert_eq!(r("0.1 + 0.2"), json!(0.3));
        assert_eq!(r("round(10 / 3, 2) + 17 % 5"), json!(5.33));
    }

    #[test]
    fn more() {
        assert_eq!(r("2 ^ 3 ^ 2"), json!(512));
        assert_eq!(r("log(8, 2)"), json!(3));
        assert_eq!(r("1e3 + pi * 0"), json!(1000));
        assert_eq!(r("min(4, -1)"), json!(-1));
    }

    #[test]
    fn errors() {
        for e in [
            "1 / 0",
            "2 +",
            "foo(1)",
            "1; drop",
            "sqrt(-1)",
            "(1",
            "10 ^ 400",
            "process.exit()",
        ] {
            assert!(evaluate(e).is_err(), "{e} should fail");
        }
        let deep = "(".repeat(200) + "1" + &")".repeat(200);
        assert!(evaluate(&deep).is_err());
    }
}
