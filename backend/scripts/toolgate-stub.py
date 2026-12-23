"""DEV ONLY: a stand-in for the Rust toolgate when it cannot be built (no cargo, no disk).

Serves the parts of the toolgate contract an agent run needs when it uses no tools:
``/healthz``, ``/readyz`` and an empty ``/v1/tools`` catalog. Tool execution and guardrail checks
answer 503 ``stub: toolgate not running`` so nothing pretends a tool ran or a policy passed.

    python scripts/toolgate-stub.py --port 8090 --token <AL_TOOLGATE_TOKEN>

Never use this in staging or production: the real toolgate enforces risk tiers, approvals,
egress allowlists and guardrails.
"""

from __future__ import annotations

import argparse
import hmac
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def make_handler(token: str) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def _send(self, code: int, body: object) -> None:
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _authorized(self) -> bool:
            got = self.headers.get("authorization", "")
            return hmac.compare_digest(got, f"Bearer {token}")

        def do_GET(self) -> None:
            if self.path in ("/healthz", "/readyz"):
                return self._send(200, {"status": "ok", "stub": True})
            if not self._authorized():
                return self._send(401, {"error": "unauthorized"})
            if self.path == "/v1/tools":
                return self._send(200, [])
            return self._send(404, {"error": "not_found"})

        def do_POST(self) -> None:
            if not self._authorized():
                return self._send(401, {"error": "unauthorized"})
            length = int(self.headers.get("content-length") or 0)
            self.rfile.read(length)
            return self._send(503, {"error": "stub: toolgate not running", "status": "unavailable"})

        def log_message(self, fmt: str, *args: object) -> None:
            pass

    return Handler


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8090)
    p.add_argument("--token", required=True)
    a = p.parse_args()
    ThreadingHTTPServer((a.host, a.port), make_handler(a.token)).serve_forever()


if __name__ == "__main__":
    main()
