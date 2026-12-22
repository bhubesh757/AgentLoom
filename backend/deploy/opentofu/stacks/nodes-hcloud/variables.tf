variable "state_passphrase" {
  description = "State encryption passphrase (>= 16 chars). Keep it in OpenBao / your password manager."
  type        = string
  sensitive   = true
}

variable "env" {
  type = string
}

variable "location" {
  type    = string
  default = "fsn1"
}

variable "server_type" {
  type    = string
  default = "cpx31"
}

variable "agent_type" {
  type    = string
  default = "cpx41"
}

variable "agent_count" {
  type    = number
  default = 2
}

variable "ssh_public_key" {
  type = string
}

variable "admin_cidrs" {
  type = list(string)
}
