env            = "prod"
template_vm_id = 9000
gateway        = "10.40.1.1"
gateway_vip    = "10.40.1.240"
ssh_public_key = "ssh-ed25519 AAAA-change-me ops@agentloom"
nodes = {
  "agentloom-prod-server-1" = { role = "server", pve_node = "pve1", ip = "10.40.1.10/24", cores = 4, memory_mb = 8192, disk_gb = 80 }
  "agentloom-prod-server-2" = { role = "server", pve_node = "pve2", ip = "10.40.1.11/24", cores = 4, memory_mb = 8192, disk_gb = 80 }
  "agentloom-prod-server-3" = { role = "server", pve_node = "pve3", ip = "10.40.1.12/24", cores = 4, memory_mb = 8192, disk_gb = 80 }
  "agentloom-prod-agent-1"  = { role = "agent", pve_node = "pve1", ip = "10.40.1.20/24", cores = 8, memory_mb = 16384, disk_gb = 200 }
  "agentloom-prod-agent-2"  = { role = "agent", pve_node = "pve2", ip = "10.40.1.21/24", cores = 8, memory_mb = 16384, disk_gb = 200 }
  "agentloom-prod-agent-3"  = { role = "agent", pve_node = "pve3", ip = "10.40.1.22/24", cores = 8, memory_mb = 16384, disk_gb = 200 }
}
