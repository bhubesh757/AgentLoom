terraform {
  required_version = ">= 1.10.0"
  backend "s3" {}
  required_providers {
    powerdns = { source = "pan-net/powerdns", version = "~> 1.5" }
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

# API key: TF_VAR_powerdns_api_key (never in tfvars).
provider "powerdns" {
  server_url = var.powerdns_url
  api_key    = var.powerdns_api_key
}
