terraform {
  required_version = ">= 1.10.0"
  backend "s3" {}
  required_providers {
    minio = { source = "aminueza/minio", version = "~> 3.6" }
  }
  # Encrypt state at rest (OpenTofu native). Passphrase from env TF_VAR_state_passphrase.
  encryption {
    key_provider "pbkdf2" "main" {
      passphrase = var.state_passphrase
    }
    method "aes_gcm" "main" {
      keys = key_provider.pbkdf2.main
    }
    state {
      method   = method.aes_gcm.main
      enforced = true
    }
    plan {
      method   = method.aes_gcm.main
      enforced = true
    }
  }
}

# Credentials from env MINIO_USER / MINIO_PASSWORD (an admin service account, not root).
provider "minio" {
  minio_server = var.minio_server
  minio_ssl    = true
}
