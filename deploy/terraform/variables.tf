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

variable "web_cpu" {
  description = "vCPUs of each service instance. 8 when the service also segments; with gpu_job = true it only converts uploads and serves the viewer, and 4 is enough."
  type        = string
  default     = "8"
}

variable "web_memory" {
  description = "Memory of each service instance (8 CPU: 32Gi; 4 CPU with gpu_job: 16Gi)."
  type        = string
  default     = "32Gi"
}

variable "gpu_job" {
  description = "Run CT segmentation and meshing on a GPU Cloud Run Job per environment (ANN-51). Needs job_bucket = true and approval of the GPU spend."
  type        = bool
  default     = false
}

variable "gpu_region" {
  description = "Region of the GPU job. asia-south2 (Delhi) offers the RTX PRO 6000; L4 in asia-south1 is invite-only (checked 21 Dec 2026)."
  type        = string
  default     = "asia-south2"
}

variable "gpu_type" {
  description = "GPU of the job: nvidia-rtx-pro-6000 or nvidia-l4 (where the region offers it)."
  type        = string
  default     = "nvidia-rtx-pro-6000"
}

variable "gpu_cpu" {
  description = "vCPUs of the GPU job. A full RTX PRO 6000 needs at least 20; an L4 at least 4."
  type        = string
  default     = "20"
}

variable "gpu_memory" {
  description = "Memory of the GPU job. A full RTX PRO 6000 needs at least 80Gi; an L4 at least 16Gi."
  type        = string
  default     = "80Gi"
}

variable "gpu_timeout" {
  description = "Longest one scan may run on the GPU job before it is stopped and reported as a timeout."
  type        = string
  default     = "3600s"
}
