# Buckets + one least-privilege service user per bucket on a self-hosted MinIO.
locals {
  buckets = { for k, v in var.buckets : k => merge(v, { name = "agentloom-${var.env}-${k}" }) }
}

resource "minio_s3_bucket" "this" {
  for_each       = local.buckets
  bucket         = each.value.name
  acl            = "private"
  object_locking = each.value.object_lock
}

resource "minio_s3_bucket_versioning" "this" {
  for_each = { for k, v in local.buckets : k => v if v.versioning }
  bucket   = minio_s3_bucket.this[each.key].bucket
  versioning_configuration {
    status = "Enabled"
  }
}

resource "minio_ilm_policy" "expire" {
  for_each = { for k, v in local.buckets : k => v if v.expire_days > 0 }
  bucket   = minio_s3_bucket.this[each.key].bucket
  rule {
    id         = "expire"
    expiration = "${each.value.expire_days}d"
  }
}

resource "minio_iam_user" "svc" {
  for_each      = local.buckets
  name          = "svc-${each.value.name}"
  force_destroy = false
}

resource "minio_iam_policy" "rw" {
  for_each = local.buckets
  name     = "rw-${each.value.name}"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucket", "s3:GetBucketLocation", "s3:ListBucketMultipartUploads"]
        Resource = ["arn:aws:s3:::${each.value.name}"]
      },
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"]
        Resource = ["arn:aws:s3:::${each.value.name}/*"]
      }
    ]
  })
}

resource "minio_iam_user_policy_attachment" "rw" {
  for_each    = local.buckets
  user_name   = minio_iam_user.svc[each.key].id
  policy_name = minio_iam_policy.rw[each.key].id
}

resource "minio_iam_service_account" "svc" {
  for_each    = local.buckets
  target_user = minio_iam_user.svc[each.key].name
  depends_on  = [minio_iam_user_policy_attachment.rw]
}
