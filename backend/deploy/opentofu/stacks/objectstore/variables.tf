variable "state_passphrase" {
  type      = string
  sensitive = true
}

variable "env" {
  type = string
}

variable "minio_server" {
  description = "host:port of the MinIO S3 endpoint (in-cluster MinIO via its gateway route, or off-site)"
  type        = string
}
