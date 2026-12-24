output "servers" {
  value = {
    for k, n in var.nodes : k => { public_ip = split("/", n.ip)[0], private_ip = split("/", n.ip)[0] }
    if n.role == "server"
  }
}

output "agents" {
  value = {
    for k, n in var.nodes : k => { public_ip = split("/", n.ip)[0], private_ip = split("/", n.ip)[0] }
    if n.role == "agent"
  }
}

output "vm_ids" {
  value = { for k, v in proxmox_virtual_environment_vm.node : k => v.vm_id }
}
