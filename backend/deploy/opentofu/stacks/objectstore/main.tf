module "buckets" {
  source = "../../modules/minio-buckets"
  env    = var.env
}
