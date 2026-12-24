"""Cross-check compose.yaml without a Docker daemon: build contexts/Dockerfiles exist, bind mounts exist,
host ports are unique, depends_on targets exist, every app service gets the env its code requires, and
the web image is wired to the API. Usage: python3 deploy/scripts/check_compose.py compose.yaml"""

from __future__ import annotations

import os
import re
import sys

import yaml

REQUIRED_ENV = {
    "api": ["AL_DATABASE_URL", "AL_REDIS_URL", "AL_TOOLGATE_URL", "AL_TOOLGATE_TOKEN", "AL_INTERNAL_TOKEN", "AL_JWT_SECRET"],
    "worker": ["AL_DATABASE_URL", "AL_REDIS_URL", "AL_TOOLGATE_URL", "AL_TOOLGATE_TOKEN"],
    "mcp": ["AL_DATABASE_URL", "AL_REDIS_URL"],
    "migrate": ["AL_DATABASE_MIGRATION_URL", "AL_APP_DB_PASSWORD"],
    "toolgate": ["TG_SERVICE_TOKEN", "TG_PORT"],
    "ingress": ["ING_SERVICE_TOKEN", "ING_API_URL", "ING_REDIS_URL", "ING_PORT"],
    "web": ["AL_WEB_API_URL", "AL_WEB_INGRESS_URL", "AL_WEB_AUTH_MODE"],
}
APP = ["postgres", "valkey", "migrate", "toolgate", "api", "worker", "mcp", "ingress", "web"]
PORTS = {"api": 8080, "mcp": 8081, "ingress": 8070, "web": 8088}


def main(path: str) -> int:
    root = os.path.dirname(os.path.abspath(path))
    doc = yaml.safe_load(open(path))
    svcs = doc["services"]
    errs: list[str] = []
    for name in APP:
        if name not in svcs:
            errs.append(f"missing service {name}")
        elif svcs[name].get("profiles"):
            errs.append(f"{name} must run without a profile (default stack)")
    host_ports: dict[str, str] = {}
    for name, s in svcs.items():
        b = s.get("build")
        if b:
            ctx = os.path.join(root, b["context"] if isinstance(b, dict) else b)
            df = os.path.join(ctx, b.get("dockerfile", "Dockerfile")) if isinstance(b, dict) else os.path.join(ctx, "Dockerfile")
            if not os.path.isdir(ctx):
                errs.append(f"{name}: build context {ctx} missing")
            if not os.path.isfile(df):
                errs.append(f"{name}: Dockerfile {df} missing")
        for v in s.get("volumes", []) or []:
            src = v.split(":")[0] if isinstance(v, str) else v.get("source", "")
            if src.startswith("./") and not os.path.exists(os.path.join(root, src)):
                errs.append(f"{name}: bind mount {src} missing")
        for p in s.get("ports", []) or []:
            m = re.match(r"^(?:127\.0\.0\.1:)?\$?\{?[A-Z_]*:?-?(\d+)\}?:(\d+)$", str(p))
            if not str(p).startswith("127.0.0.1:"):
                errs.append(f"{name}: port {p} is not bound to 127.0.0.1")
            if m:
                host = m.group(1)
                if host in host_ports:
                    errs.append(f"host port {host} used by {host_ports[host]} and {name}")
                host_ports[host] = name
                if name in PORTS and int(m.group(2)) != PORTS[name]:
                    errs.append(f"{name}: container port {m.group(2)} != contract {PORTS[name]}")
        deps = s.get("depends_on", {})
        for d in deps if isinstance(deps, (list, dict)) else []:
            if d not in svcs:
                errs.append(f"{name}: depends_on unknown service {d}")
        env = s.get("environment", {}) or {}
        for k in REQUIRED_ENV.get(name, []):
            if k not in env:
                errs.append(f"{name}: env {k} missing")
        for k, v in env.items() if isinstance(env, dict) else []:
            if v is not None and re.search(r"change-?me", str(v), re.I):
                errs.append(f"{name}: {k} still has a change-me default")
    if svcs.get("web", {}).get("environment", {}).get("AL_WEB_API_URL", "").find("8080") < 0:
        errs.append("web: AL_WEB_API_URL does not point at the api port 8080")
    if svcs.get("ingress", {}).get("environment", {}).get("ING_API_URL") != "http://api:8080":
        errs.append("ingress: ING_API_URL must be http://api:8080")
    for e in errs:
        print("  -", e)
    return 1 if errs else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
