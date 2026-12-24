module "dns" {
  source     = "../../modules/dns-powerdns"
  zone       = var.zone
  gateway_ip = var.gateway_ip
}
