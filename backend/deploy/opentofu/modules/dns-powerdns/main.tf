# Optional. A records on a self-hosted PowerDNS authoritative server. Skip this stack if your
# registrar or another DNS host holds the zone; create the same records there by hand.
resource "powerdns_record" "gateway" {
  for_each = toset(var.hosts)
  zone     = var.zone
  name     = "${each.value}.${var.zone}"
  type     = "A"
  ttl      = var.ttl
  records  = [var.gateway_ip]
}

# Let's Encrypt may only issue for this zone.
resource "powerdns_record" "caa" {
  zone    = var.zone
  name    = var.zone
  type    = "CAA"
  ttl     = 3600
  records = ["0 issue \"letsencrypt.org\""]
}
