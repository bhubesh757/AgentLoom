#!/usr/bin/env bash
# End-to-end smoke test of a running dev stack (scripts/dev-stack.sh start). Uses only curl, jq and openssl.
#   1. dev token -> create agent -> Incident Copilot style flow (trigger -> agent -> condition ->
#      devops-deploy-rollback (high risk) -> output) -> publish
#   2. run -> live steps over SSE from the Rust ingress -> approval -> approve -> succeeded
#   3. second run -> reject -> blocked
#   4. signed webhook through the ingress starts a run (and a replay is deduplicated)
#   5. MCP server: list_flows + start_run with an API key
# Exit code 0 only if every check passes.
set -uo pipefail   # no -e: every check reports, the exit code sums them up
STACK_DIR="${STACK_DIR:-/tmp/agentloom-stack}"
# shellcheck disable=SC1091
[ -f "$STACK_DIR/stack.env" ] && . "$STACK_DIR/stack.env"
A="${API_URL:-http://localhost:18080}"; ING="${INGRESS_URL:-}"; MCP="${MCP_URL:-}"
J='content-type: application/json'
T="smoke-$(date +%s)"
pass=0; fail=0
ok()  { pass=$((pass + 1)); printf '\033[32mPASS\033[0m %s\n' "$*"; }
bad() { fail=$((fail + 1)); printf '\033[31mFAIL\033[0m %s\n' "$*"; }
check() { if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1: got '$2', want '$3'"; fi; }

tok() { curl -fsS -XPOST "$A/v1/auth/dev-token" -H "$J" -d "{\"tenant_name\":\"$T\",\"email\":\"$1@$T.test\",\"role\":\"$1\"}" | jq -r .access_token; }
OWNER="Authorization: Bearer $(tok owner)"; APPROVER="Authorization: Bearer $(tok approver)"
[ "${#OWNER}" -gt 40 ] && ok "dev token issued" || { bad "dev token"; exit 1; }

wait_status() { # RUN WANT [SECONDS]
  local s=""; for _ in $(seq 1 $((${3:-20} * 10))); do
    s=$(curl -fsS "$A/v1/runs/$1" -H "$OWNER" | jq -r .status); [ "$s" = "$2" ] && break; sleep 0.1; done; echo "$s"; }

AGENT=$(curl -fsS -XPOST "$A/v1/agents" -H "$OWNER" -H "$J" -d '{"name":"Triage agent","role":"solo",
  "description":"Classifies an alert","provider":"mock","model":"mock-1",
  "systemPrompt":"You triage production alerts and say how severe they are."}' | jq -r .id)
[ "$AGENT" != null ] && ok "agent created $AGENT" || bad "agent create"

FLOW_BODY=$(jq -n --arg agent "$AGENT" '{name:"Incident Copilot (smoke)", description:"alert -> triage -> rollback with approval",
  nodes:[
    {id:"t", type:"trigger",   data:{label:"Alert"}},
    {id:"a", type:"agent",     data:{label:"Triage", refId:$agent}},
    {id:"c", type:"condition", data:{label:"Critical?", config:{expression:"severity == '\''high'\''"}}},
    {id:"r", type:"tool",      data:{label:"Roll back", refId:"devops-deploy-rollback",
                                     config:{input:{service:"checkout-api", environment:"staging", dryRun:true}}}},
    {id:"o", type:"output",    data:{label:"Done"}}],
  edges:[{id:"1",source:"t",target:"a"},{id:"2",source:"a",target:"c"},
         {id:"3",source:"c",target:"r",sourceHandle:"true"},{id:"4",source:"c",target:"o",sourceHandle:"false"},
         {id:"5",source:"r",target:"o"}]}')
FLOW=$(curl -fsS -XPOST "$A/v1/flows" -H "$OWNER" -H "$J" -d "$FLOW_BODY" | jq -r .id)
check "flow published" "$(curl -fsS -XPOST "$A/v1/flows/$FLOW/publish" -H "$OWNER" | jq -r .status)" published

start_run() { curl -fsS -XPOST "$A/v1/runs" -H "$OWNER" -H "$J" -H "Idempotency-Key: $T-$1" \
  -d "{\"flowId\":\"$FLOW\",\"input\":{\"service\":\"checkout-api\",\"severity\":\"critical\",\"text\":\"5xx spike after deploy\"}}" | jq -r .id; }

# --- approve path, live over SSE from the ingress (API SSE if no ingress)
SSE_BASE="${ING:-$A}"
RUN=$(start_run approve)
SSE_OUT=$(mktemp); curl -sN --max-time 40 "$SSE_BASE/v1/runs/$RUN/events" -H "$OWNER" -H 'Accept: text/event-stream' >"$SSE_OUT" &
SSE_PID=$!
check "approve run waits for approval" "$(wait_status "$RUN" waiting_approval)" waiting_approval
APPR=$(curl -fsS "$A/v1/approvals" -H "$OWNER" | jq -r ".items[] | select(.runId==\"$RUN\") | .id")
check "approval is for the rollback tool" "$(curl -fsS "$A/v1/approvals" -H "$OWNER" | jq -r ".items[] | select(.runId==\"$RUN\") | .toolId")" devops-deploy-rollback
check "approver decides" "$(curl -fsS -XPOST "$A/v1/approvals/$APPR/decision" -H "$APPROVER" -H "$J" -d '{"decision":"approve","reason":"smoke"}' | jq -r .status)" approved
check "approve run succeeds" "$(wait_status "$RUN" succeeded)" succeeded
wait "$SSE_PID" || true
grep -q '"type": *"approval"' "$SSE_OUT" && ok "SSE ($SSE_BASE) carried an approval event" || bad "no approval event over SSE"
grep -q '"type": *"done"' "$SSE_OUT" && ok "SSE carried the done event" || bad "no done event over SSE"
check "SSE step events" "$(grep -c '"type": *"step"' "$SSE_OUT" | awk '{print ($1 >= 5) ? "ok" : $1}')" ok
STEPS=$(curl -fsS "$A/v1/runs/$RUN/steps" -H "$OWNER" | jq -c '[.[] | select(.status != "waiting") | "\(.nodeId):\(.status)"]')
check "steps in the DB" "$STEPS" '["t:ok","a:ok","c:ok","r:ok","o:ok"]'
# Last-Event-ID resume on the ingress: everything after the 2nd event, nothing before
SECOND=$(grep '^id:' "$SSE_OUT" | sed -n 2p | sed 's/^id: *//')
RESUMED=$(curl -sN --max-time 10 "$SSE_BASE/v1/runs/$RUN/events" -H "$OWNER" -H "Last-Event-ID: $SECOND" | grep -c '^id:' || true)
TOTAL=$(grep -c '^id:' "$SSE_OUT")
check "Last-Event-ID resume replays the rest" "$RESUMED" "$((TOTAL - 2))"
rm -f "$SSE_OUT"

# --- reject path
RUN2=$(start_run reject)
check "reject run waits for approval" "$(wait_status "$RUN2" waiting_approval)" waiting_approval
APPR2=$(curl -fsS "$A/v1/approvals" -H "$OWNER" | jq -r ".items[] | select(.runId==\"$RUN2\") | .id")
curl -fsS -XPOST "$A/v1/approvals/$APPR2/decision" -H "$APPROVER" -H "$J" -d '{"decision":"reject","reason":"not now"}' >/dev/null
check "rejected run is blocked" "$(wait_status "$RUN2" blocked)" blocked

# --- signed webhook through the ingress
if [ -n "$ING" ]; then
  TRIG=$(curl -fsS -XPOST "$A/v1/flows/$FLOW/triggers" -H "$OWNER" -H "$J" -d '{"name":"pagerduty"}')
  TID=$(jq -r .id <<<"$TRIG"); SECRET=$(jq -r .secret <<<"$TRIG")
  BODY='{"service":"checkout-api","severity":"low","text":"disk 81%"}'
  TS=$(date +%s); SIG="sha256=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -r | cut -d' ' -f1)"
  hook() { curl -sS -o /dev/stdout -w ' %{http_code}' -XPOST "$ING/hooks/$TID" -H "$J" -H "X-AgentLoom-Timestamp: $TS" \
    -H "X-AgentLoom-Signature: $1" -H "X-AgentLoom-Delivery: $T-d1" --data-binary "$BODY"; }
  R1=$(hook "$SIG"); HRUN=$(jq -r .run_id <<<"${R1% *}")
  check "signed webhook accepted" "${R1##* }" 202
  check "webhook run (low severity skips the rollback) succeeds" "$(wait_status "$HRUN" succeeded)" succeeded
  R2=$(hook "$SIG"); check "replayed delivery is deduplicated to the same run" "$(jq -r '"\(.run_id) \(.deduplicated)"' <<<"${R2% *}")" "$HRUN true"
  R3=$(hook "sha256=$(printf '0%.0s' $(seq 1 64))"); check "bad signature rejected" "${R3##* }" 401
else
  bad "ingress not running: webhook checks skipped"
fi

# --- MCP server (streamable HTTP, JSON-RPC) with an API key
if [ -n "$MCP" ]; then
  KEY=$(curl -fsS -XPOST "$A/v1/api-keys" -H "$OWNER" -H "$J" -d '{"name":"smoke mcp"}' | jq -r .key)
  mcp() { curl -fsS -XPOST "$MCP" -H "$J" -H 'Accept: application/json, text/event-stream' -H "Authorization: Bearer $KEY" \
    -H 'MCP-Protocol-Version: 2025-06-18' -d "$1"; }
  mcp '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}' >/dev/null
  TOOLS=$(mcp '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq -r '[.result.tools[].name] | sort | join(",")')
  check "MCP tools" "$TOOLS" "get_run,list_agents,list_flows,list_pending_approvals,start_run"
  LF=$(mcp '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_flows","arguments":{}}}')
  grep -q "$FLOW" <<<"$LF" && ok "MCP list_flows shows the flow" || bad "MCP list_flows: $LF"
  SR=$(mcp "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"start_run\",\"arguments\":{\"flow_id\":\"$FLOW\",\"input\":{\"severity\":\"low\",\"text\":\"from mcp\"}}}}")
  MRUN=$(jq -r '.result.structuredContent.run_id // .result.structuredContent.id // empty' <<<"$SR")
  [ -z "$MRUN" ] && MRUN=$(jq -r '.result.content[0].text' <<<"$SR" | jq -r '.run_id // .id' 2>/dev/null || true)
  check "MCP start_run run succeeds" "$(wait_status "$MRUN" succeeded)" succeeded
else
  bad "mcp not running: MCP checks skipped"
fi

echo "smoke: $pass passed, $fail failed"
[ "$fail" = 0 ]
