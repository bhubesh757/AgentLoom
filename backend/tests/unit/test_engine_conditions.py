"""Parity of the Python condition language / helpers with the front-end engine (index.ts)."""

from __future__ import annotations

import math
from typing import Any

import pytest

from agentloom.engine.conditions import (
    eval_condition,
    extract_vars,
    js_number,
    js_string,
    js_truthy,
    parse_input,
    render_template,
    text,
)
from agentloom.engine.fill import fill_tool_input

# the exact cases of web/src/lib/engine/engine.test.ts
TS_CASES: list[tuple[str, dict[str, Any], bool]] = [
    ("severity == 'high'", {"severity": "high"}, True),
    ("severity == 'high'", {"severity": "low"}, False),
    ("count > 3", {"count": 5}, True),
    ("count <= 3", {"count": 5}, False),
    ("msg contains 'disk'", {"msg": "Disk full"}, True),
    ("a == 1 && b == 2", {"a": 1, "b": 2}, True),
    ("a == 1 && b == 3", {"a": 1, "b": 2}, False),
    ("a == 9 || b == 2", {"a": 1, "b": 2}, True),
    ("flag", {"flag": True}, True),
]

# further cases, each checked by hand against JavaScript semantics
JS_CASES: list[tuple[str, dict[str, Any], bool]] = [
    ("count > 3", {"count": "5"}, True),  # Number('5')
    ("count > 3", {"count": "five"}, False),  # NaN comparisons are false
    ("count >= 5", {"count": 5.0}, True),
    ("n == 5", {"n": 5.0}, True),  # String(5.0) === '5'
    ("n == 5.0", {"n": 5}, True),  # literal parsed by Number()
    ("v > 0x10", {"v": 17}, True),  # hex literal
    ("x == null", {"x": None}, True),
    ("missing == 'undefined'", {}, True),
    ("missing != 'x'", {}, True),
    ("a.b.c == 'deep'", {"a": {"b": {"c": "deep"}}}, True),
    ("list.0 == 'first'", {"list": ["first"]}, True),
    ("list.length > 1", {"list": [1, 2]}, True),
    ("status != 'ok'", {"status": "OK"}, False),  # case-insensitive
    ("ok == true", {"ok": True}, True),
    ("ok == 'TRUE'", {"ok": True}, True),
    ("msg contains 'Disk'", {"msg": None}, False),
    ("msg contains ''", {"msg": None}, True),
    ("flag", {"flag": []}, True),  # arrays are truthy in JS
    ("flag", {"flag": ""}, False),
    ("flag", {"flag": 0}, False),
    ("flag", {}, False),
    ("a == 1 || ", {"a": 2}, False),
    ("a == 'x' && b > 3 || c contains 'y'", {"a": "x", "b": 1, "c": "yes"}, True),
    ("a == 'x' && b > 3 || c contains 'y'", {"a": "x", "b": 1, "c": "no"}, False),
    ('  severity   ==   "HIGH"  ', {"severity": "high"}, True),
    ("weird $$ text", {}, False),
    ("obj == '[object Object]'", {"obj": {"k": 1}}, True),
    ("arr == '1,2'", {"arr": [1, 2]}, True),
]


@pytest.mark.parametrize(("expr", "variables", "expected"), TS_CASES + JS_CASES)
def test_eval_condition(expr: str, variables: dict[str, Any], expected: bool) -> None:
    assert eval_condition(expr, variables) is expected


def test_js_coercions() -> None:
    assert js_number("") == 0
    assert js_number(" 12 ") == 12
    assert js_number(None) == 0
    assert js_number(True) == 1
    assert math.isnan(js_number("1_000"))
    assert math.isnan(js_number("nan"))
    assert math.isnan(js_number({}))
    assert js_number("Infinity") == math.inf
    assert js_number("0b101") == 5
    assert js_number([7]) == 7
    assert js_string(1e21) == "1e+21"
    assert js_string(0.5) == "0.5"
    assert js_string(None) == "null"
    assert js_truthy(math.nan) is False
    assert js_truthy({}) is True
    assert js_truthy("0") is True


@pytest.mark.parametrize(
    ("value", "start", "expected"),
    [
        ({"severity": "P1"}, {}, "high"),
        ({"severity": "critical"}, {}, "high"),
        ({"severity": "sev 2"}, {}, "medium"),
        ({"severity": "warn"}, {}, "medium"),
        ("the checkout service is down", {}, "high"),
        ("latency degraded", {}, "medium"),
        ("all good", {}, None),
        ({"severity": "low"}, {}, "low"),
        ("outage!", {"severity": "info"}, "info"),  # an existing value is not overridden by text
    ],
)
def test_extract_vars_severity(value: Any, start: dict[str, Any], expected: str | None) -> None:
    out = dict(start)
    extract_vars(value, out)
    assert out.get("severity") == expected


def test_extract_vars_copies_primitives_only() -> None:
    out: dict[str, Any] = {}
    extract_vars({"a": 1, "b": "x", "c": None, "d": {"n": 1}, "e": [1]}, out)
    assert out == {"a": 1, "b": "x", "c": None}


def test_render_template_and_text() -> None:
    v = {"service": "api", "severity": "high"}
    assert render_template("{{ input }} on {{service}} / {{missing}}!", "boom", v) == "boom on api / !"
    assert render_template("{{input}}", {"a": 1.0}, {}) == '{\n  "a": 1\n}'
    assert text("s") == "s"
    assert text([1, 2]) == "[\n  1,\n  2\n]"


def test_parse_input() -> None:
    assert parse_input({"text": '{"severity": "critical"}'}) == {"severity": "critical"}
    assert parse_input({"text": "plain words"}) == "plain words"
    assert parse_input({"alertname": "X"}) == {"alertname": "X"}


SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "properties": {
        "service": {"type": "string"},
        "environment": {"type": "string", "enum": ["dev", "staging", "prod"]},
        "priority": {"type": "string", "enum": ["P1", "P2", "P3"]},
        "count": {"type": "integer"},
        "tags": {"type": "array"},
        "title": {"type": "string"},
        "optional": {"type": "string"},
    },
    "required": ["service", "environment", "priority", "count", "tags", "title"],
}


def test_fill_tool_input_fills_required_only() -> None:
    args = fill_tool_input(
        SCHEMA, {"reply": "line one\n\nline two"}, {"input": {"environment": "prod"}}, {"service": "api"}
    )
    assert args == {
        "environment": "prod",  # node config wins
        "service": "api",  # from run variables
        "priority": "P3",  # DEFAULTS value inside the enum
        "count": 1,
        "tags": ["line one", "line two"],
        "title": "line one line two",
    }
    assert "optional" not in args  # strict schemas: never add extra keys
    assert fill_tool_input(SCHEMA, "x", None, {"service": 5})["service"] == "unknown-service"  # wrong type -> default
