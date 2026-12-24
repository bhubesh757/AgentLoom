# OpenTofu (servers, object storage, DNS)

Small on purpose: OpenTofu only makes machines, buckets and DNS records. Ansible (`../ansible`) turns the
machines into a 3-server HA k3s cluster, and Argo CD (`../platform`) installs everything on it.

| Stack | What it makes | Provider (open source) |
|---|---|---|
| `stacks/nodes-hcloud` | 3 k3s servers (spread placement group) + N agents, private network, firewall, floating IP | hetznercloud/hcloud |
| `stacks/nodes-proxmox` | same, as VMs on your own Proxmox VE hosts (pick this OR hcloud) | bpg/proxmox |
| `stacks/objectstore` | MinIO buckets `agentloom-<env>-{pg-backups,velero,harbor,loki,tempo,langfuse,artifacts}`, versioning, expiry, one least-privilege service account each | aminueza/minio |
| `stacks/dns` (optional) | A records for app/api/hooks/auth/... + CAA on a self-hosted PowerDNS | pan-net/powerdns |

State: S3 backend pointed at an off-site MinIO (`backend.hcl.example`), encrypted with OpenTofu's native
state encryption (`TF_VAR_state_passphrase`). Credentials only from env vars, never tfvars.

```bash
cd deploy/opentofu/stacks/nodes-hcloud          # or nodes-proxmox
cp backend.hcl.example backend.hcl                # fill endpoint/bucket
export HCLOUD_TOKEN=... TF_VAR_state_passphrase=... AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...   # MinIO keys for state
tofu init -backend-config=backend.hcl
tofu plan -var-file=prod.tfvars -out plan.bin && tofu apply plan.bin
tofu output -raw ansible_inventory > ../../../ansible/inventory/prod/hosts.yml
```
`objectstore` runs after the cluster's MinIO (or the off-site MinIO) is up; copy its `service_accounts`
output into OpenBao (`kv/agentloom/<env>/s3/<bucket>`), then never print it again.

Lock files: generate on a machine with registry access and commit them:
`tofu providers lock -platform=linux_amd64 -platform=darwin_arm64` in each stack.
Validated offline here with a filesystem mirror of the provider release zips (`tofu validate`, `tofu fmt -check`).
