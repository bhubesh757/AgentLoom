"""Offline cross-check of render.yaml (Render Blueprint): Dockerfiles/contexts exist, every fromService /
fromDatabase / fromGroup reference resolves, each service gets the settings its code requires, ports match
the contract, no placeholder secrets. Usage: python3 deploy/scripts/check_render.py render.yaml"""

from __future__ import annotations

import os
import re
import sys

import yaml

PORT = {"agentloom-api": "8080", "agentloom-mcp": "8081", "agentloom-toolgate": "8090",
        "agentloom-ingress": "8070", "agentloom-web": "8088"}
PY_NEEDS = ["PAAS_DATABASE_URL", "AL_REDIS_URL", "TOOLGATE_HOSTPORT", "AL_TOOLGATE_TOKEN"]
NEEDS = {
    "agentloom-api": PY_NEEDS + ["AL_INTERNAL_TOKEN", "AL_APP_DB_PASSWORD", "AL_OIDC_ISSUER", "AL_OIDC_JWKS_URL"],
    "agentloom-worker": PY_NEEDS + ["AL_APP_DB_PASSWORD"],
    "agentloom-mcp": PY_NEEDS + ["AL_APP_DB_PASSWORD"],
    "agentloom-toolgate": ["TG_SERVICE_TOKEN", "TG_PORT"],
    "agentloom-ingress": ["ING_API_URL", "ING_SERVICE_TOKEN", "ING_REDIS_URL", "ING_PORT"],
    "agentloom-web": ["AL_WEB_API_URL", "AL_WEB_INGRESS_URL", "AL_WEB_AUTH_MODE", "AL_WEB_OIDC_ISSUER"],
}


def main(path: str) -> int:
    root = os.path.dirname(os.path.abspath(path))
    doc = yaml.safe_load(open(path))
    errs: list[str] = []
    groups = {g["name"]: {e["key"] for e in g["envVars"]} for g in doc.get("envVarGroups", [])}
    svcs = {s["name"]: s for s in doc["services"]}
    dbs = {d["name"] for d in doc.get("databases", [])}
    for name, s in svcs.items():
        if s.get("runtime") == "docker":
            ctx = os.path.join(root, s["dockerContext"])
            df = os.path.join(root, s["dockerfilePath"])
            if not os.path.isdir(ctx):
                errs.append(f"{name}: dockerContext {s['dockerContext']} missing")
            if not os.path.isfile(df):
                errs.append(f"{name}: dockerfilePath {s['dockerfilePath']} missing")
        keys: set[str] = set()
        for e in s.get("envVars", []) or []:
            if "fromGroup" in e:
                if e["fromGroup"] not in groups:
                    errs.append(f"{name}: unknown env group {e['fromGroup']}")
                keys |= groups.get(e["fromGroup"], set())
                continue
            keys.add(e["key"])
            fs, fd = e.get("fromService"), e.get("fromDatabase")
            if fs:
                tgt = svcs.get(fs["name"])
                if not tgt:
                    errs.append(f"{name}: {e['key']} references unknown service {fs['name']}")
                elif tgt["type"] != fs["type"]:
                    errs.append(f"{name}: {e['key']} type {fs['type']} != {tgt['type']} of {fs['name']}")
                elif "envVarKey" in fs and fs["envVarKey"] not in {x.get("key") for x in tgt.get("envVars", [])}:
                    errs.append(f"{name}: {e['key']} -> {fs['name']} has no {fs['envVarKey']}")
            if fd and fd["name"] not in dbs:
                errs.append(f"{name}: {e['key']} references unknown database {fd['name']}")
            if re.search(r"change-?me", str(e.get("value", "")), re.I):
                errs.append(f"{name}: {e['key']} has a placeholder value")
            if e["key"] == "PORT" and name in PORT and str(e["value"]) != PORT[name]:
                errs.append(f"{name}: PORT {e['value']} != contract {PORT[name]}")
        for k in NEEDS.get(name, []):
            if k not in keys:
                errs.append(f"{name}: missing {k}")
        cmd = s.get("dockerCommand", "") + " " + s.get("preDeployCommand", "")
        if s.get("dockerfilePath", "").endswith("Dockerfile.python") and "paas-env" not in s.get("dockerCommand", ""):
            errs.append(f"{name}: python services must start through paas-env")
        if "*" in cmd:
            errs.append(f"{name}: '*' in a command may be globbed; use an env var instead")
    for e in errs:
        print("  -", e)
    return 1 if errs else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
