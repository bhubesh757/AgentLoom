output "gateway_ip" {
  value = module.nodes.gateway_ip
}

# tofu output -raw ansible_inventory > ../../../ansible/inventory/<env>/hosts.yml
output "ansible_inventory" {
  value = templatefile("${path.module}/../inventory.yml.tftpl", {
    env     = var.env
    servers = module.nodes.servers
    agents  = module.nodes.agents
    vip     = module.nodes.gateway_ip
  })
}
