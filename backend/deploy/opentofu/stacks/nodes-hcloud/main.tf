module "nodes" {
  source         = "../../modules/nodes-hcloud"
  name           = "agentloom-${var.env}"
  location       = var.location
  server_count   = 3
  agent_count    = var.agent_count
  server_type    = var.server_type
  agent_type     = var.agent_type
  ssh_public_key = var.ssh_public_key
  admin_cidrs    = var.admin_cidrs
  labels         = { env = var.env }
}
