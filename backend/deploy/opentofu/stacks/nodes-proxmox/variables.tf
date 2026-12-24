variable "state_passphrase" {
  type      = string
  sensitive = true
}

variable "env" {
  type = string
}

variable "nodes" {
  type = map(object({
    role      = string
    pve_node  = string
    ip        = string
    cores     = number
    memory_mb = number
    disk_gb   = number
  }))
}

variable "template_vm_id" {
  type = number
}

variable "gateway" {
  type = string
}

variable "gateway_vip" {
  description = "First address of the MetalLB pool; the Envoy Gateway LoadBalancer gets it"
  type        = string
}

variable "ssh_public_key" {
  type = string
}
