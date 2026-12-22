#!/usr/bin/env bash
# Post-deploy smoke test.
#  1) wait until /healthz reports EXPECT_VERSION (Argo CD finished rolling out)
#  2) /readyz is 200 (db + redis + toolgate)
#  3) GET /v1/tools works with the smoke tenant's API key
#  4) start a run of the smoke agent (mock LLM in the smoke tenant) and wait for succeeded
# Env: BASE_URL, EXPECT_VERSION (git sha), SMOKE_API_KEY (al_... for the synthetic smoke tenant),
#      SMOKE_AGENT_ID (optional; default looks up the agent named "smoke-echo")
set -euo pipefail
: "${BASE_URL:?}" "${EXPECT_VERSION:?}" "${SMOKE_API_KEY:?}"
auth=(-H "Authorization: Bearer ${SMOKE_API_KEY}")
deadline=$((SECONDS + ${SMOKE_WAIT_SECONDS:-900}))

echo "waiting for version ${EXPECT_VERSION:0:7} at $BASE_URL"
until body=$(curl -fsS --max-time 5 "$BASE_URL/healthz" 2>/dev/null) && [[ "$body" == *"$EXPECT_VERSION"* || "$body" == *"${EXPECT_VERSION:0:7}"* ]]; do
  (( SECONDS < deadline )) || { echo "::error::version never reached: $body"; exit 1; }
  sleep 15
done
echo "healthz: $body"

curl -fsS --max-time 10 "$BASE_URL/readyz" > /dev/null && echo "readyz ok"
curl -fsS --max-time 10 "${auth[@]}" "$BASE_URL/v1/tools" | python3 -c 'import json,sys; t=json.load(sys.stdin); print("tools:", len(t)); assert len(t) > 0'

agent="${SMOKE_AGENT_ID:-}"
if [[ -z "$agent" ]]; then
  agent=$(curl -fsS "${auth[@]}" "$BASE_URL/v1/agents?limit=200" \
    | python3 -c 'import json,sys; d=json.load(sys.stdin); items=d.get("items", d) if isinstance(d, dict) else d; print(next(a["id"] for a in items if a["name"]=="smoke-echo"))')
fi
run=$(curl -fsS "${auth[@]}" -H "Content-Type: application/json" -H "Idempotency-Key: smoke-${EXPECT_VERSION}-$(date +%s)" \
  -d "{\"agent_id\":\"$agent\",\"input\":{\"message\":\"smoke\"}}" "$BASE_URL/v1/runs" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
echo "run $run started"
for _ in $(seq 1 40); do
  status=$(curl -fsS "${auth[@]}" "$BASE_URL/v1/runs/$run" | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')
  case "$status" in
    succeeded) echo "smoke OK"; exit 0 ;;
    failed|blocked|cancelled) echo "::error::smoke run ended $status"; exit 1 ;;
  esac
  sleep 3
done
echo "::error::smoke run still $status after 120 s"; exit 1
