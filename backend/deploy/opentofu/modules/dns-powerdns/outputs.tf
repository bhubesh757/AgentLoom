output "fqdns" {
  value = [for r in powerdns_record.gateway : trimsuffix(r.name, ".")]
}
