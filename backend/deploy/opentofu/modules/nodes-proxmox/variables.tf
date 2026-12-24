variable "name" {
  type = string
}

variable "nodes" {
  description = <<-EOT
    VMs to create. role = server | agent. Put the three servers on three different Proxmox hosts.
    Example: { "agentloom-prod-server-1" = { role = "server", pve_node = "pve1", ip = "10.40.1.10/24", cores = 4, memory_mb = 8192, disk_gb = 80 } }
  EOT
  type = map(object({
    role      = string
    pve_node  = string
    ip        = string
    cores     = number
    memory_mb = number
    disk_gb   = number
  }))
  validation {
    condition     = length([for n in var.nodes : n if n.role == "server"]) % 2 == 1
    error_message = "Use an odd number of server nodes (etcd quorum), normally 3."
  }
}

variable "template_vm_id" {
  description = "VM id of a cloud-init ready Debian 12 template on every Proxmox node"
  type        = number
}

variable "gateway" {
  description = "Default gateway of the node LAN"
  type        = string
}

variable "dns_servers" {
  type    = list(string)
  default = ["1.1.1.1", "9.9.9.9"]
}

variable "bridge" {
  type    = string
  default = "vmbr0"
}

variable "datastore" {
  type    = string
  default = "local-lvm"
}

variable "ssh_public_key" {
  type = string
}

variable "admin_user" {
  type    = string
  default = "ops"
}
