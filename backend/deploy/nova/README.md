# AgentLoom on a small home server (nova)

The whole backend and web app on one 2-core, 4 GB machine, using the Ollama already installed there.
Nothing is opened to the network: every port is on nova's `127.0.0.1` and you connect through SSH.

## Start it (on nova)

```bash
cd ~/agentloom/backend
bash scripts/gen-secrets.sh                                   # once
echo "OLLAMA_MCP_TOKEN=$(openssl rand -hex 32)" >> .env       # once
docker compose -f compose.yaml -f deploy/nova/compose.nova.yaml up -d
```

nova's `.env` also sets `API_PORT=18080` and `AL_WEB_API_URL=http://localhost:18080`, because another
service there uses 8080. The first build takes a long time on 2 cores (Rust); images are cached after that.

## Use it (from the Mac)

```bash
ssh -N -L 8088:127.0.0.1:8088 -L 18080:127.0.0.1:18080 -L 8070:127.0.0.1:8070 -L 8081:127.0.0.1:8081 bhubesh@nova
```

Open http://localhost:8088, sign in with the filled-in workspace, then Flows > Nova Incident Copilot > Run.
`python3 seed-demo.py` creates that demo; `--run` also runs it in the terminal.

## Good to know

- **Sign-in is dev mode**: whoever can reach the API port can sign in as owner. Keep it behind SSH. For a
  public address switch to Keycloak (`deploy/vps`) first.
- **Models are slow here** (about 6 tokens per second), so a run takes a few minutes. Change the model with
  `NOVA_LLM_MODEL` in `.env`.
- **Failures are visible**: the mock fallback is off, so a model problem fails the run.
- **`devops-*` tools are simulated** by toolgate; no real service is restarted.
- **Ollama MCP** (`ollama-mcp`) has `ask_model`, `list_models` and `embed_text`. In a flow, use an MCP node with
  server `ollama`; the previous step's output becomes `input`.
