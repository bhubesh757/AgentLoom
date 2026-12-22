variable "state_passphrase" {
  type      = string
  sensitive = true
}

variable "powerdns_url" {
  type = string
}

variable "zone" {
  type = string
}

variable "gateway_ip" {
  type = string
}

variable "powerdns_api_key" {
  type      = string
  sensitive = true
}
