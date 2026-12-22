# Copy these into the GitHub repository variables (Settings > Secrets and variables > Actions > Variables).
output "github_repository_variables" {
  description = "Values for the repository variables read by .github/workflows/release.yml."
  value = {
    GCP_PROJECT_ID     = var.project_id
    GCP_REGION         = var.region
    GCP_WIF_PROVIDER   = google_iam_workload_identity_pool_provider.github.name
    GCP_DEPLOY_SA      = google_service_account.deploy["staging"].email
    GCP_PROD_DEPLOY_SA = google_service_account.deploy["production"].email
    AR_REPO            = google_artifact_registry_repository.ct.repository_id
    STAGING_SERVICE    = google_cloud_run_v2_service.app["staging"].name
    PROD_SERVICE       = google_cloud_run_v2_service.app["production"].name
    GPU_REGION         = var.gpu_job ? var.gpu_region : ""
    STAGING_GPU_JOB    = var.gpu_job ? google_cloud_run_v2_job.gpu["staging"].name : ""
    PROD_GPU_JOB       = var.gpu_job ? google_cloud_run_v2_job.gpu["production"].name : ""
  }
}

output "staging_url" {
  value = google_cloud_run_v2_service.app["staging"].uri
}

output "production_url" {
  value = google_cloud_run_v2_service.app["production"].uri
}
