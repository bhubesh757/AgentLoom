output "bucket_names" {
  value = module.buckets.bucket_names
}

output "service_accounts" {
  sensitive = true
  value     = module.buckets.service_accounts
}
