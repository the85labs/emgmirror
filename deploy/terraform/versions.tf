# ANN-68 release pipeline infrastructure. CODE ONLY.
#
#   !!! REQUIRES FOUNDER + SENIOR PM APPROVAL IN LINEAR (ANN-68, human-only step) BEFORE ANY `terraform apply`. !!!
#
# Agents and CI never run `terraform apply` on this module. `terraform fmt` / `terraform validate`
# (with `terraform init -backend=false`) are the only commands run on it without that approval.
terraform {
  required_version = ">= 1.6"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0, < 8.0"
    }
  }

  # State: local by default. Before the first apply, the founder may switch to a GCS bucket:
  # backend "gcs" { bucket = "<project>-tfstate" prefix = "ctapp-release" }
}

provider "google" {
  project = var.project_id
  region  = var.region
}
