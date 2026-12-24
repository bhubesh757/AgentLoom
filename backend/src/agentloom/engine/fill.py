"""Port of the front end's ``fillToolInput``: build tool args from node config, the incoming value and
run variables, filling only the tool's *required* fields (toolgate schemas are strict:
``additionalProperties: false``, so nothing else may be added)."""

from __future__ import annotations

import re
from typing import Any

from agentloom.engine.conditions import text

DEFAULTS: dict[str, Any] = {
    "to": "oncall@example.com",
    "ticketId": "INC0000001",
    "status": "in_progress",
    "channel": "#incidents",
    "service": "unknown-service",
    "namespace": "default",
    "priority": "P3",
}
_SHORT = re.compile(r"title|subject|name|summary", re.IGNORECASE)


def fill_tool_input(
    schema: dict[str, Any] | None,
    value: Any,
    config: dict[str, Any] | None = None,
    variables: dict[str, Any] | None = None,
) -> dict[str, Any]:
    schema = schema or {}
    variables = variables or {}
    cfg_input = (config or {}).get("input")
    base: dict[str, Any] = dict(cfg_input) if isinstance(cfg_input, dict) else {}
    obj: dict[str, Any] = value if isinstance(value, dict) else {}
    if isinstance(value, str):
        body = value
    elif isinstance(obj.get("reply"), str):
        body = obj["reply"]
    else:
        body = text(value)
    props: dict[str, Any] = schema.get("properties") or {}
    for req in schema.get("required") or []:
        if req in base:
            continue
        sch = props.get(req) or {}
        t = sch.get("type")
        known = obj.get(req)
        if known is None:
            known = variables.get(req)
        if known is not None and (t != "string" or isinstance(known, str)):
            base[req] = known
            continue
        enum = sch.get("enum") or []
        if enum:
            base[req] = DEFAULTS[req] if DEFAULTS.get(req) is not None and DEFAULTS[req] in enum else enum[0]
            continue
        if req in DEFAULTS:
            base[req] = [DEFAULTS[req]] if t == "array" else DEFAULTS[req]
            continue
        if t == "string":
            base[req] = re.sub(r"\s+", " ", body)[:120] if _SHORT.search(req) else body[:4000]
        elif t == "array":
            base[req] = [line for line in re.split(r"\n+", body) if line][:50]
        elif t in ("number", "integer"):
            base[req] = 1
        elif t == "boolean":
            base[req] = True
        else:
            base[req] = obj
    return base
