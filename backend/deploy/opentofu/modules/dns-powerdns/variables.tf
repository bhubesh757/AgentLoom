variable "zone" {
  description = "Zone with trailing dot, e.g. agentloom.example.com."
  type        = string
}

variable "gateway_ip" {
  type = string
}

variable "hosts" {
  description = "Names (relative to the zone) that point at the gateway"
  type        = list(string)
  default     = ["app", "api", "hooks", "auth", "mcp", "grafana", "langfuse", "errors", "harbor", "argocd"]
}

variable "ttl" {
  type    = number
  default = 300
}
