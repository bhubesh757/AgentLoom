"""Exact Python ports of the front-end engine helpers (``web/src/lib/engine/index.ts``).

* :func:`eval_condition` - ``evalCondition``: ``a == 'x' && b > 3 || c contains 'y'``. No ``eval``:
  ``||`` splits into parts, ``&&`` into clauses, each clause is ``<path> <op> <literal>`` or a bare
  variable name (JS truthiness). Comparison semantics follow JavaScript: ``==``/``!=`` compare
  ``String(x).toLowerCase()``, ``> < >= <=`` compare ``Number(x)``, ``contains`` is a case-insensitive
  substring test.
* :func:`extract_vars` - ``extractVars``: copies primitive fields of an object output into the run
  variables and normalises ``severity`` to ``high``/``medium``.
* :func:`render_template` - the ``transform`` node: ``{{input}}`` then ``{{var}}`` substitution.
* :func:`text` - ``text()``: strings as-is, anything else as ``JSON.stringify(v, null, 2)``.

The helpers ``js_string``, ``js_number`` and ``js_truthy`` reproduce JavaScript's ``String()``,
``Number()`` and ``Boolean()`` for JSON values, so both engines take the same branch for the same flow.
"""

from __future__ import annotations

import json
import math
import re
from typing import Any

_CLAUSE = re.compile(r"([A-Za-z0-9_.]+)\s*(==|!=|>=|<=|>|<|contains)\s*(.+)\Z")
_QUOTED = re.compile(r"""['"].*['"]\Z""")
_JS_DECIMAL = re.compile(r"[+-]?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|Infinity)\Z")
_JS_RADIX = re.compile(r"0([xX][0-9a-fA-F]+|[oO][0-7]+|[bB][01]+)\Z")
_SEV_HIGH = re.compile(r"(critical|sev ?1|p1|p0|high|major)\Z")
_SEV_MED = re.compile(r"(sev ?2|p2|warning|warn|medium)\Z")
_TEXT_HIGH = re.compile(r"\b(sev ?1|critical|p1|outage|down|high)\b", re.ASCII)
_TEXT_MED = re.compile(r"\b(sev ?2|warning|degraded|medium)\b", re.ASCII)
_TPL_INPUT = re.compile(r"\{\{\s*input\s*\}\}")
_TPL_VAR = re.compile(r"\{\{\s*(\w+)\s*\}\}", re.ASCII)
_UNDEFINED = object()


def _normalise(value: Any) -> Any:
    """Integral floats become ints, like JS numbers print (``5.0`` -> ``5``)."""
    if isinstance(value, float) and value.is_integer() and abs(value) < 1e21:
        return int(value)
    if isinstance(value, dict):
        return {k: _normalise(v) for k, v in value.items()}
    if isinstance(value, list | tuple):
        return [_normalise(v) for v in value]
    return value


def js_stringify(value: Any, indent: int | None = None) -> str:
    """``JSON.stringify(value, null, indent)`` for JSON-like values."""
    return json.dumps(_normalise(value), indent=indent, ensure_ascii=False, default=str)


def text(value: Any) -> str:
    return value if isinstance(value, str) else js_stringify(value, 2)


def _number_to_string(n: float) -> str:
    if math.isnan(n):
        return "NaN"
    if math.isinf(n):
        return "Infinity" if n > 0 else "-Infinity"
    if float(n).is_integer() and abs(n) < 1e21:
        return str(int(n))
    r = repr(float(n))
    if "e" in r:  # 1e+21 / 1e-07 like JS
        mant, exp = r.split("e")
        sign = "-" if exp.startswith("-") else "+"
        return f"{mant.removesuffix('.0')}e{sign}{exp.lstrip('+-').lstrip('0') or '0'}"
    return r


def js_string(value: Any) -> str:
    """JavaScript ``String(value)`` (``None`` stands for both ``null`` and a missing key)."""
    if value is _UNDEFINED:
        return "undefined"
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, int | float):
        return _number_to_string(float(value)) if isinstance(value, float) else str(value)
    if isinstance(value, str):
        return value
    if isinstance(value, list | tuple):
        return ",".join("" if v is None else js_string(v) for v in value)
    if isinstance(value, dict):
        return "[object Object]"
    return str(value)


def js_number(value: Any) -> float:
    """JavaScript ``Number(value)``."""
    if value is _UNDEFINED:
        return math.nan
    if value is None or value is False:
        return 0.0
    if value is True:
        return 1.0
    if isinstance(value, int | float):
        return float(value)
    if isinstance(value, list | tuple):
        return js_number(js_string(value))
    if isinstance(value, dict):
        return math.nan
    s = str(value).strip()
    if s == "":
        return 0.0
    if _JS_DECIMAL.match(s):
        return float(s.replace("Infinity", "inf"))
    m = _JS_RADIX.match(s)
    if m:
        base = {"x": 16, "o": 8, "b": 2}[m.group(1)[0].lower()]
        return float(int(m.group(1)[1:], base))
    return math.nan


def js_truthy(value: Any) -> bool:
    """JavaScript ``Boolean(value)``: objects and arrays (even empty) are truthy."""
    if value is _UNDEFINED or value is None or value is False:
        return False
    if isinstance(value, int | float) and not isinstance(value, bool):
        return not (value == 0 or (isinstance(value, float) and math.isnan(value)))
    if isinstance(value, str):
        return value != ""
    return True


def _get_path(variables: dict[str, Any], key: str) -> Any:
    cur: Any = variables
    for part in key.split("."):
        if cur is None or cur is _UNDEFINED:
            return _UNDEFINED
        if isinstance(cur, dict):
            cur = cur.get(part, _UNDEFINED)
        elif isinstance(cur, list | str):
            if part == "length":
                cur = len(cur)
            elif part.isdigit() and int(part) < len(cur):
                cur = cur[int(part)]
            else:
                cur = _UNDEFINED
        else:
            cur = _UNDEFINED
    return cur


def _literal(raw: str) -> Any:
    right: Any = raw.strip()
    if _QUOTED.match(right):
        return right[1:-1]
    if right in ("true", "false"):
        return right == "true"
    num = js_number(right)
    if not math.isnan(num):
        return num
    return right


def _clause(clause: str, variables: dict[str, Any]) -> bool:
    c = clause.strip()
    m = _CLAUSE.match(c)
    if not m:
        return js_truthy(variables.get(c, _UNDEFINED))
    key, op, raw = m.groups()
    left = _get_path(variables, key)
    right = _literal(raw)
    if op == "==":
        return js_string(left).lower() == js_string(right).lower()
    if op == "!=":
        return js_string(left).lower() != js_string(right).lower()
    if op == "contains":
        base = "" if left is None or left is _UNDEFINED else js_string(left)
        return js_string(right).lower() in base.lower()
    a, b = js_number(left), js_number(right)
    if op == ">":
        return a > b
    if op == "<":
        return a < b
    if op == ">=":
        return a >= b
    return a <= b


def eval_condition(expr: str, variables: dict[str, Any]) -> bool:
    """Port of ``evalCondition`` (see module docstring). Never raises for any input string."""
    return any(all(_clause(c, variables) for c in part.split("&&")) for part in expr.split("||"))


def extract_vars(value: Any, into: dict[str, Any]) -> None:
    """Port of ``extractVars``: mutates ``into``."""
    if isinstance(value, dict):
        for k, v in value.items():
            if not isinstance(v, dict | list):
                into[k] = v
    sev_raw = into.get("severity")
    sev = js_string("" if sev_raw is None else sev_raw).lower()
    if _SEV_HIGH.match(sev):
        into["severity"] = "high"
    elif _SEV_MED.match(sev):
        into["severity"] = "medium"
    s = text(value).lower()
    if "severity" not in into or into["severity"] == "":
        if _TEXT_HIGH.search(s):
            into["severity"] = "high"
        elif _TEXT_MED.search(s):
            into["severity"] = "medium"


def render_template(template: str, value: Any, variables: dict[str, Any]) -> str:
    """Port of the ``transform`` node: ``{{input}}`` first, then ``{{name}}`` from the run variables."""
    out = _TPL_INPUT.sub(lambda _m: text(value), template)

    def _var(m: re.Match[str]) -> str:
        v = variables.get(m.group(1))
        return "" if v is None else js_string(v)

    return _TPL_VAR.sub(_var, out)


def parse_input(run_input: Any) -> Any:
    """The trigger value. ``{"text": "..."}`` (what the UI sends) is unwrapped and JSON-parsed if it
    is JSON, like the front end's ``JSON.parse(input)`` with a plain-text fallback."""
    if isinstance(run_input, dict) and len(run_input) == 1:
        (key, inner), *_ = run_input.items()
        if key in ("text", "input") and isinstance(inner, str):
            try:
                return json.loads(inner)
            except ValueError:
                return inner
    return run_input
