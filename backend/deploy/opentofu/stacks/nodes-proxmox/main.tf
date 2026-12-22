module "nodes" {
  source         = "../../modules/nodes-proxmox"
  name           = "agentloom-${var.env}"
  nodes          = var.nodes
  template_vm_id = var.template_vm_id
  gateway        = var.gateway
  ssh_public_key = var.ssh_public_key
}
