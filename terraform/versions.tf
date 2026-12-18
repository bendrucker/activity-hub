terraform {
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5"
    }

    # No resource here uses it. random_password.hub_admin moved to
    # bendrucker/infrastructure, and Terraform needs the provider's schema to
    # destroy the instance this root still holds. Drop it after that apply.
    random = {
      source  = "hashicorp/random"
      version = "~> 3"
    }
  }
}
