output "servers" {
  description = "k3s servers: name -> {public_ip, private_ip}"
  value = {
    for s in hcloud_server.server : s.name => {
      public_ip  = s.ipv4_address
      private_ip = one(s.network[*].ip)
    }
  }
}

output "agents" {
  description = "k3s agents: name -> {public_ip, private_ip}"
  value = {
    for s in hcloud_server.agent : s.name => {
      public_ip  = s.ipv4_address
      private_ip = one(s.network[*].ip)
    }
  }
}

output "gateway_ip" {
  value = hcloud_floating_ip.gateway.ip_address
}
