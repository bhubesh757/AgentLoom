variable "name" {
  description = "Cluster name prefix, e.g. agentloom-prod"
  type        = string
}

variable "location" {
  description = "Hetzner location (fsn1, nbg1, hel1, ash, hil, sin)"
  type        = string
  default     = "fsn1"
}

variable "server_count" {
  description = "k3s server (control plane + etcd) nodes. Must be odd: 3 for HA."
  type        = number
  default     = 3
  validation {
    condition     = var.server_count % 2 == 1
    error_message = "server_count must be odd (etcd quorum)."
  }
}

variable "agent_count" {
  description = "k3s agent (worker) nodes"
  type        = number
  default     = 2
}

variable "server_type" {
  type    = string
  default = "cpx31"
}

variable "agent_type" {
  type    = string
  default = "cpx41"
}

variable "image" {
  type    = string
  default = "debian-12"
}

variable "ssh_public_key" {
  description = "Public key Ansible uses to log in (never a private key)"
  type        = string
}

variable "admin_cidrs" {
  description = "CIDRs allowed to reach SSH (22) and the k3s API (6443)"
  type        = list(string)
}

variable "network_cidr" {
  type    = string
  default = "10.40.0.0/16"
}

variable "labels" {
  type    = map(string)
  default = {}
}
