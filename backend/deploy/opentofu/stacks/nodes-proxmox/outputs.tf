output "ansible_inventory" {
  value = templatefile("${path.module}/../inventory.yml.tftpl", {
    env     = var.env
    servers = module.nodes.servers
    agents  = module.nodes.agents
    vip     = var.gateway_vip
  })
}
