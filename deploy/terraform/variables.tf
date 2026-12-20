variable "project_id" {
  description = "Google Cloud project that hosts the app (today: ct-to-3d-11222226)."
  type        = string
}

variable "region" {
  description = "Region for Artifact Registry and Cloud Run."
  type        = string
  default     = "asia-south1"
}

variable "github_repository" {
  description = "The only GitHub repository whose workflows may deploy (owner/name)."
  type        = string
  default     = "85LABS/emgmirror"
}

variable "github_branch_ref" {
  description = "The only git ref whose workflow runs may deploy."
  type        = string
  default     = "refs/heads/main"
}

variable "ar_repository_id" {
  description = "Artifact Registry Docker repository id (repository variable AR_REPO)."
  type        = string
  default     = "ct"
}

variable "staging_service" {
  description = "Cloud Run service name for staging (repository variable STAGING_SERVICE)."
  type        = string
  default     = "ct-to-3d-staging"
}

variable "prod_service" {
  description = "Cloud Run service name for production (repository variable PROD_SERVICE). The live demo service today is ct-to-3d; import it rather than creating a second one."
  type        = string
  default     = "ct-to-3d"
}

variable "public" {
  description = "Allow unauthenticated access (allUsers run.invoker) to both services, as the current demo does."
  type        = bool
  default     = true
}

variable "staging_min_instances" {
  description = "Minimum instances for staging. 0 = no idle cost; first request after idle is a cold start."
  type        = number
  default     = 0
}

variable "prod_min_instances" {
  description = "Minimum instances for production. 1 keeps demos fast but bills continuously."
  type        = number
  default     = 0
}

variable "keep_image_versions" {
  description = "Most recent image versions Artifact Registry keeps regardless of age (rollback depth)."
  type        = number
  default     = 30
}

variable "job_bucket" {
  description = "Create one private bucket per environment for uploads and results, and point the service at it (CTAPP_STORAGE=gcs). Needs founder + Senior PM approval (ANN-30 AC 11)."
  type        = bool
  default     = false
}
