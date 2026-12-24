variable "env" {
  type = string
}

variable "buckets" {
  description = "bucket suffix -> settings. Final name: agentloom-<env>-<suffix>."
  type = map(object({
    versioning  = bool
    expire_days = number # 0 = keep forever
    object_lock = optional(bool, false)
  }))
  default = {
    "pg-backups" = { versioning = true, expire_days = 35 }  # CloudNativePG base backups + WAL (PITR window 30 d)
    "velero"     = { versioning = true, expire_days = 35 }  # cluster backups (off-site MinIO in prod)
    "harbor"     = { versioning = false, expire_days = 0 }  # registry blobs
    "loki"       = { versioning = false, expire_days = 31 } # logs
    "tempo"      = { versioning = false, expire_days = 15 } # traces
    "langfuse"   = { versioning = false, expire_days = 90 } # LLM traces / media
    "artifacts"  = { versioning = true, expire_days = 0 }   # run outputs, uploaded knowledge files
  }
}
