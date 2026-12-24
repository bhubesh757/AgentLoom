terraform {
  required_version = ">= 1.10.0"
  backend "s3" {}
  required_providers {
    proxmox = { source = "bpg/proxmox", version = "~> 0.78" }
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

# Endpoint and API token from env PROXMOX_VE_ENDPOINT / PROXMOX_VE_API_TOKEN.
provider "proxmox" {
  ssh {
    agent = true
  }
}
