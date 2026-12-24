# Single VPS: Docker Compose + Caddy (automatic HTTPS)

One Linux server runs the whole product with real HTTPS certificates, Keycloak sign-in, a systemd unit (starts at boot) and nightly database backups.

## Prerequisites
- A server with Ubuntu 22.04/24.04 or Debian 12, 4 vCPU, 8 GB RAM, 60 GB disk, a public IPv4 (any provider: Hetzner, DigitalOcean, OVH, a local DC...).
- A domain you control. Create DNS **A records** pointing at the server IP for `app.`, `api.`, `mcp.` and `auth.<your-domain>`. Check:
  ```bash
  dig +short app.agentloom.mycompany.com      # expect: your server's IP
  ```
- An e-mail address for Let's Encrypt.

## Steps (as root on the server)
1. Install Docker and Git:
   ```bash
   curl -fsSL https://get.docker.com | sh
   apt-get install -y git python3
   docker compose version            # expect: Docker Compose version v2.x
   ```
2. Get the code into `/opt/agentloom`:
   ```bash
   git clone https://github.com/bhubesh757/AgentLoom.git /opt/agentloom && cd /opt/agentloom
   ```
3. Install (replace the domain and e-mail with yours):
   ```bash
   AL_DOMAIN=agentloom.mycompany.com ACME_EMAIL=you@mycompany.com bash deploy/vps/install.sh
   ```
   It opens ports 22/80/443 (ufw), writes `.env` with random secrets in prod mode, writes the Keycloak realm for your domain (no demo user), builds the images (5-15 min), installs `agentloom.service` and the nightly backup cron, and starts everything. Expected last lines:
   ```
   [install] started. Check: systemctl status agentloom; ...
     DNS: point these A/AAAA records at this server's public IP ...
   ```
4. Create your first user: open `https://auth.<domain>/admin`, log in as `admin` with `KC_ADMIN_PASSWORD` from `/opt/agentloom/.env` (`grep KC_ADMIN_PASSWORD /opt/agentloom/.env`). In realm **agentloom**: Users > Add user, set a password, add the attribute `tenant_id` (any UUID, e.g. from `uuidgen`) and the realm role `owner`. Then turn on OTP for the admin account.

## Check it works
```bash
systemctl status agentloom --no-pager        # expect: active (exited)
cd /opt/agentloom && docker compose -f compose.yaml -f deploy/vps/compose.vps.yaml ps    # all running/healthy, migrate exited 0
curl -fsS https://api.agentloom.mycompany.com/healthz       # {"status":"ok",...}
curl -s -o /dev/null -w '%{http_code}\n' https://api.agentloom.mycompany.com/internal/v1/triggers/x   # 404 (never public)
```
Open `https://app.<domain>` and sign in with the user from step 4.

## Backups
- Nightly at 02:00 IST: `pg_dump` of `agentloom` and `keycloak` into `/var/backups/agentloom` (14 days). Run now: `sudo deploy/vps/backup.sh`.
- Copy them off the server (a backup on the same disk dies with it), e.g. `restic` or `rclone` to object storage.
- Restore: `sudo deploy/vps/backup.sh restore /var/backups/agentloom/agentloom-<stamp>.dump agentloom`.

## Update and roll back
```bash
cd /opt/agentloom && git pull && systemctl reload agentloom        # rebuilds changed images, migrates, restarts
git checkout <previous-good-commit> && systemctl reload agentloom  # roll back the code (the database stays)
```

## What this target lacks
One machine: a disk or host failure means downtime until you restore a backup on a new server. No autoscaling and no network policies between containers (the compose network is shared). For HA move to k3s option B or a managed Kubernetes.
