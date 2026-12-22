# ANN-68: what .github/workflows/release.yml needs, and nothing more.
#   - Artifact Registry Docker repository for the ctapp image
#   - two Cloud Run services (staging, production) running as a runtime service account with no roles
#   - Workload Identity Federation pool + provider: only GitHub OIDC tokens from var.github_repository,
#     on var.github_branch_ref, in the GitHub environments "staging" or "production" are accepted
#   - two deploy service accounts, no keys:
#       ctapp-deploy-staging : impersonable only from environment "staging"; pushes images, deploys staging
#       ctapp-deploy-prod    : impersonable only from environment "production" (founder approval);
#                              reads images, deploys production, reads the staging service's commit label
#
# REQUIRES FOUNDER + SENIOR PM APPROVAL IN LINEAR (ANN-68) BEFORE `terraform apply`. See deploy/RELEASE.md.

locals {
  apis = [
    "artifactregistry.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "run.googleapis.com",
    "storage.googleapis.com",
    "sts.googleapis.com",
  ]
  # The release workflow runs on this placeholder until its first deploy replaces the image.
  placeholder_image = "us-docker.pkg.dev/cloudrun/container/hello"
  services = {
    staging    = { name = var.staging_service, min = var.staging_min_instances, protect = false }
    production = { name = var.prod_service, min = var.prod_min_instances, protect = true }
  }
  subject = {
    staging    = "repo:${var.github_repository}:environment:staging"
    production = "repo:${var.github_repository}:environment:production"
  }
}

resource "google_project_service" "apis" {
  for_each           = toset(local.apis)
  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

# ---- images

resource "google_artifact_registry_repository" "ct" {
  project       = var.project_id
  location      = var.region
  repository_id = var.ar_repository_id
  format        = "DOCKER"
  description   = "ctapp images, tagged with the git commit SHA (ANN-68 release pipeline)"

  cleanup_policy_dry_run = false
  cleanup_policies {
    id     = "keep-recent"
    action = "KEEP"
    most_recent_versions {
      keep_count = var.keep_image_versions
    }
  }
  cleanup_policies {
    id     = "delete-old"
    action = "DELETE"
    condition {
      tag_state  = "ANY"
      older_than = "7776000s" # 90 days
    }
  }

  depends_on = [google_project_service.apis]
}

# ---- runtime

resource "google_service_account" "runtime" {
  project      = var.project_id
  account_id   = "ctapp-runtime"
  display_name = "ctapp Cloud Run runtime (no project roles)"
  depends_on   = [google_project_service.apis]
}

resource "google_cloud_run_v2_service" "app" {
  for_each = local.services

  project             = var.project_id
  location            = var.region
  name                = each.value.name
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = each.value.protect

  template {
    service_account                  = google_service_account.runtime.email
    execution_environment            = "EXECUTION_ENVIRONMENT_GEN2"
    timeout                          = "3600s"
    max_instance_request_concurrency = 40

    scaling {
      min_instance_count = each.value.min
      max_instance_count = 1 # jobs live on the instance's disk (deploy/ctapp/README.md)
    }

    containers {
      image = local.placeholder_image
      ports {
        container_port = 8080
      }
      resources {
        limits = {
          cpu    = "8"
          memory = "32Gi"
        }
        cpu_idle          = false # --no-cpu-throttling: the worker runs after the upload request returns
        startup_cpu_boost = true
      }
      dynamic "env" {
        # ANN-30 AC 11: jobs mirrored to this environment's bucket survive a restart or redeploy
        for_each = var.job_bucket ? {
          CTAPP_STORAGE    = "gcs"
          CTAPP_GCS_BUCKET = google_storage_bucket.jobs[each.key].name
        } : {}
        content {
          name  = env.key
          value = env.value
        }
      }
      startup_probe {
        http_get {
          path = "/api/health"
        }
        period_seconds    = 10
        failure_threshold = 30
      }
    }
  }

  lifecycle {
    # the release workflow owns the image and the commit-sha label
    ignore_changes = [
      template[0].containers[0].image,
      labels,
      client,
      client_version,
    ]
  }

  depends_on = [google_project_service.apis]
}

resource "google_cloud_run_v2_service_iam_member" "public" {
  for_each = var.public ? local.services : {}

  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.app[each.key].name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# ---- GitHub Workload Identity Federation (no JSON keys anywhere)

resource "google_iam_workload_identity_pool" "github" {
  project                   = var.project_id
  workload_identity_pool_id = "github-release"
  display_name              = "GitHub release pipeline"
  description               = "GitHub Actions OIDC for ${var.github_repository} (ANN-68)"
  depends_on                = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  display_name                       = "GitHub"

  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
    "attribute.ref"        = "assertion.ref"
    "attribute.workflow"   = "assertion.workflow_ref"
  }

  # Only this repository, only main, only jobs in the staging/production GitHub environments.
  attribute_condition = join(" && ", [
    "assertion.repository == '${var.github_repository}'",
    "assertion.ref == '${var.github_branch_ref}'",
    "(assertion.sub == '${local.subject.staging}' || assertion.sub == '${local.subject.production}')",
  ])

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

# ---- deploy service accounts

resource "google_service_account" "deploy" {
  for_each = {
    staging    = "ctapp-deploy-staging"
    production = "ctapp-deploy-prod"
  }

  project      = var.project_id
  account_id   = each.value
  display_name = "ctapp release pipeline: deploy ${each.key} (GitHub environment ${each.key} only)"
  depends_on   = [google_project_service.apis]
}

resource "google_service_account_iam_member" "wif" {
  for_each = local.subject

  service_account_id = google_service_account.deploy[each.key].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principal://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/subject/${each.value}"
}

# staging pushes images (and the build cache); production only reads them
resource "google_artifact_registry_repository_iam_member" "push" {
  project    = var.project_id
  location   = var.region
  repository = google_artifact_registry_repository.ct.name
  role       = "roles/artifactregistry.writer"
  member     = google_service_account.deploy["staging"].member
}

resource "google_artifact_registry_repository_iam_member" "read" {
  project    = var.project_id
  location   = var.region
  repository = google_artifact_registry_repository.ct.name
  role       = "roles/artifactregistry.reader"
  member     = google_service_account.deploy["production"].member
}

# each deploy account may update only its own service
resource "google_cloud_run_v2_service_iam_member" "deploy" {
  for_each = local.services

  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.app[each.key].name
  role     = "roles/run.developer"
  member   = google_service_account.deploy[each.key].member
}

# production's default sha is "what staging runs now": read the staging service's commit-sha label
resource "google_cloud_run_v2_service_iam_member" "prod_reads_staging" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.app["staging"].name
  role     = "roles/run.viewer"
  member   = google_service_account.deploy["production"].member
}

# deploying a revision that runs as the runtime account requires actAs on it
resource "google_service_account_iam_member" "act_as_runtime" {
  for_each = google_service_account.deploy

  service_account_id = google_service_account.runtime.name
  role               = "roles/iam.serviceAccountUser"
  member             = each.value.member
}

# ---- Persistent job storage (ANN-30 AC 11). Off until founder + Senior PM approve: set job_bucket = true.

resource "google_storage_bucket" "jobs" {
  for_each = var.job_bucket ? local.services : {}

  project                     = var.project_id
  name                        = "${var.project_id}-${each.value.name}-jobs"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false

  # a delete must really remove the upload (ANN-30 AC 6/8): no object versions and no soft-delete copies
  versioning {
    enabled = false
  }
  soft_delete_policy {
    retention_duration_seconds = 0
  }

  depends_on = [google_project_service.apis]
}

resource "google_storage_bucket_iam_member" "runtime_jobs" {
  for_each = google_storage_bucket.jobs

  bucket = each.value.name
  role   = "roles/storage.objectUser"
  member = google_service_account.runtime.member
}
