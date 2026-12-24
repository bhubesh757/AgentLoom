#!/usr/bin/env python3
"""Validate the k3s platform offline-ish, the same way locally and in CI.

  fetch   helm pull every pinned upstream chart named in deploy/platform/values.yaml into a cache dir
  schemas extract the CRDs of those charts (plus extra CRD URLs) and write kubeconform JSON schemas
  render  render each platform Application's chart with its exact valuesObject and kubeconform it

Usage: platform_charts.py {fetch|schemas|render} [--env prod] [--cache DIR] [--schemas DIR]
Needs: helm, kubeconform on PATH; PyYAML. Reads YAML as data only.
"""
import argparse, json, os, re, subprocess, sys
import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # backend/
PLATFORM = os.path.join(ROOT, "deploy", "platform")
# CRDs that are not inside a pinned chart (installed by an operator or a release manifest).
EXTRA_CRDS = [
    "https://github.com/cert-manager/cert-manager/releases/download/{cert-manager}/cert-manager.crds.yaml",
    "https://github.com/kedacore/keda/releases/download/v{keda}/keda-{keda}-crds.yaml",
    # Argo CD itself is installed by Ansible (k3s HelmChart), pinned there: argocd_chart_version 10.20.13 = v3.6.7
    "https://raw.githubusercontent.com/argoproj/argo-cd/v3.6.7/manifests/crds/application-crd.yaml",
    "https://raw.githubusercontent.com/argoproj/argo-cd/v3.6.7/manifests/crds/appproject-crd.yaml",
    "https://raw.githubusercontent.com/argoproj/argo-cd/v3.6.7/manifests/crds/applicationset-crd.yaml",
]
SKIP_KINDS = "CustomResourceDefinition,ClickHouseCluster,KeeperCluster"


class Loader(yaml.SafeLoader):
    pass


Loader.add_constructor("tag:yaml.org,2002:value", lambda l, n: l.construct_scalar(n))


def sh(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def applications(env):
    out = sh(["helm", "template", "p", PLATFORM, "-f", f"{PLATFORM}/values-{env}.yaml"], check=True).stdout
    return [d for d in yaml.safe_load_all(out) if d and d.get("kind") == "Application"]


def charts(env):
    for a in applications(env):
        src = a["spec"]["source"]
        if "chart" in src:
            yield a, src


def tgz_path(cache, src):
    return os.path.join(cache, f"{src['chart']}-{src['targetRevision']}.tgz")


def cmd_fetch(args):
    os.makedirs(args.cache, exist_ok=True)
    failed = []
    for app, src in charts(args.env):
        dst = tgz_path(args.cache, src)
        if os.path.exists(dst):
            continue
        repo, chart, ver = src["repoURL"], src["chart"], src["targetRevision"]
        if repo.startswith("http"):
            cmd = ["helm", "pull", chart, "--repo", repo, "--version", ver, "-d", args.cache]
        else:  # OCI registry host/path
            cmd = ["helm", "pull", f"oci://{repo}/{chart}", "--version", ver, "-d", args.cache]
        r = sh(cmd)
        print(("OK   " if r.returncode == 0 else "FAIL ") + f"{app['metadata']['name']}: {chart} {ver}")
        if r.returncode:
            failed.append(app["metadata"]["name"])
            print("     " + r.stderr.strip()[:300])
    if failed:
        sys.exit(f"could not fetch: {', '.join(failed)}")


def strict(o):
    if isinstance(o, dict):
        if o.get("type") == "object" and "properties" in o and "additionalProperties" not in o \
                and not o.get("x-kubernetes-preserve-unknown-fields"):
            o["additionalProperties"] = False
        for v in o.values():
            strict(v)
    elif isinstance(o, list):
        for v in o:
            strict(v)


def write_schemas(docs, out):
    n = 0
    for d in docs:
        if not d or d.get("kind") != "CustomResourceDefinition":
            continue
        g, kind = d["spec"]["group"], d["spec"]["names"]["kind"].lower()
        for v in d["spec"]["versions"]:
            s = (v.get("schema") or {}).get("openAPIV3Schema")
            if not s:
                continue
            s = json.loads(json.dumps(s))
            strict(s)
            os.makedirs(f"{out}/{g}", exist_ok=True)
            with open(f"{out}/{g}/{kind}_{v['name']}.json", "w") as f:
                json.dump(s, f)
            n += 1
    return n


def cmd_schemas(args):
    total = 0
    versions = {src["chart"]: src["targetRevision"] for _, src in charts(args.env)}
    for _, src in charts(args.env):
        tgz = tgz_path(args.cache, src)
        if not os.path.exists(tgz):
            continue
        r = sh(["helm", "template", "x", tgz, "--include-crds", "--kube-version", args.kube,
                "--set", "crds.enabled=true", "--set", "installCRDs=true"])
        docs = [d for d in re.split(r"^---\s*$", r.stdout, flags=re.M) if re.search(r"^kind: CustomResourceDefinition", d, re.M)]
        total += write_schemas((yaml.load(d, Loader=Loader) for d in docs), args.schemas)
    for url in EXTRA_CRDS:
        try:
            url = url.format(**{"cert-manager": versions["cert-manager"], "keda": versions["keda"]})
        except KeyError:
            continue
        r = sh(["curl", "-fsSL", "--max-time", "60", url])
        if r.returncode == 0:
            total += write_schemas(yaml.load_all(r.stdout, Loader=Loader), args.schemas)
        else:
            print(f"warn: could not download {url}")
    print(f"wrote {total} CRD schemas to {args.schemas}")


def kubeconform(manifests, args):
    return sh(["kubeconform", "-strict", "-summary", "-output", "text", "-skip", SKIP_KINDS,
               "-kubernetes-version", args.kube,
               "-schema-location", f"{args.schemas}/{{{{.Group}}}}/{{{{.ResourceKind}}}}_{{{{.ResourceAPIVersion}}}}.json",
               "-schema-location", "default", "-"], input=manifests)


def cmd_render(args):
    ok = fail = skip = 0
    for app, src in charts(args.env):
        name, ns = app["metadata"]["name"], app["spec"]["destination"]["namespace"]
        tgz = tgz_path(args.cache, src)
        if not os.path.exists(tgz):
            print(f"SKIP {name}: {src['chart']} {src['targetRevision']} not fetched"); skip += 1; continue
        vals = os.path.join(args.cache, f"values-{args.env}-{name}.yaml")
        with open(vals, "w") as f:
            yaml.safe_dump(src.get("helm", {}).get("valuesObject", {}), f)
        r = sh(["helm", "template", src.get("helm", {}).get("releaseName", name), tgz, "-n", ns, "-f", vals,
                "--kube-version", args.kube, "--api-versions", "monitoring.coreos.com/v1",
                "--api-versions", "clickhouse.com/v1alpha1/ClickHouseCluster",
                "--api-versions", "clickhouse.com/v1alpha1/KeeperCluster"])
        if r.returncode:
            print(f"FAIL {name}: helm template: {r.stderr.strip()[:400]}"); fail += 1; continue
        k = kubeconform(r.stdout, args)
        lines = k.stdout.strip().splitlines()
        print(("OK   " if k.returncode == 0 else "FAIL ") + f"{name}: {lines[-1] if lines else k.stderr.strip()}")
        for line in [l for l in lines if " is invalid" in l or "failed validation" in l][:5]:
            print("     " + line[:300])
        ok, fail = (ok + 1, fail) if k.returncode == 0 else (ok, fail + 1)
    print(f"TOTAL ok={ok} fail={fail} skipped={skip}")
    if fail or (skip and args.strict):
        sys.exit(1)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("cmd", choices=["fetch", "schemas", "render"])
    p.add_argument("--env", default="prod")
    p.add_argument("--cache", default=os.environ.get("CHART_CACHE", "/tmp/agentloom-charts"))
    p.add_argument("--schemas", default=os.environ.get("CRD_SCHEMAS", "/tmp/agentloom-crd-schemas"))
    p.add_argument("--kube", default="1.35.0")
    p.add_argument("--strict", action="store_true", help="fail when a chart could not be fetched")
    a = p.parse_args()
    {"fetch": cmd_fetch, "schemas": cmd_schemas, "render": cmd_render}[a.cmd](a)


if __name__ == "__main__":
    main()
