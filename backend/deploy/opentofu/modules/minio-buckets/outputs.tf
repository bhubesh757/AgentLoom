output "bucket_names" {
  value = { for k, b in minio_s3_bucket.this : k => b.bucket }
}

# Write these into OpenBao (kv/agentloom/<env>/s3/<bucket>) right after apply, then never print them.
output "service_accounts" {
  sensitive = true
  value = {
    for k, sa in minio_iam_service_account.svc : k => {
      access_key = sa.access_key
      secret_key = sa.secret_key
    }
  }
}
