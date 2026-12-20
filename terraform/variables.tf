variable "project_id" {
  type        = string
  description = "Existing Google Cloud project, with billing, for this deployment."
}

variable "region" {
  type        = string
  description = "Regional Cloud Run, storage, Firestore, Cloud Tasks and Eventarc location."
  default     = "us-central1"
}

variable "name" {
  type        = string
  description = "Resource prefix, unique within the project."
  default     = "phonesupport"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,18}[a-z0-9]$", var.name))
    error_message = "Use 4–20 lowercase letters, numbers or hyphens, starting with a letter and ending in a letter or number."
  }
}

variable "image" {
  type        = string
  description = "Image with the application config and simplesupport executable. Leave null for the initial resource bootstrap."
  default     = null
}

variable "twilio_account_sid" {
  type        = string
  description = "Twilio account or subaccount SID for the configured phone numbers."
  validation {
    condition     = can(regex("^AC[0-9a-fA-F]{32}$", var.twilio_account_sid))
    error_message = "Use a valid Twilio Account SID."
  }
}

variable "public_url" {
  type        = string
  description = "Optional HTTPS origin Twilio will sign, such as a custom domain."
  default     = null
  validation {
    condition     = var.public_url == null || can(regex("^https://[a-zA-Z0-9.-]+/?$", var.public_url))
    error_message = "Use an HTTPS origin without a path or query."
  }
}

variable "agent_members" {
  type        = set(string)
  description = "Principals that can invoke agent capabilities for every configured product. An empty set leaves the service restricted by IAM."
  default     = []
  validation {
    condition     = alltrue([for member in var.agent_members : member != "allUsers" && member != "allAuthenticatedUsers"])
    error_message = "Agent access requires explicit principals."
  }
}

variable "operator_members" {
  type        = set(string)
  description = "Principals allowed to invoke the private worker for recording replay."
  default     = []
  validation {
    condition     = alltrue([for member in var.operator_members : member != "allUsers" && member != "allAuthenticatedUsers"])
    error_message = "Worker access requires explicit principals."
  }
}

variable "enable_agent" {
  type        = bool
  description = "Deploy the authenticated agent API."
  default     = true
}

variable "enable_github" {
  type        = bool
  description = "Enable the GitHub adapter and provision its credential slots. Disable when all products use a custom ticket adapter."
  default     = true
}

variable "notification_channels" {
  type        = list(string)
  description = "Cloud Monitoring notification channel resource names for failure alerts."
  default     = []
}

variable "github_user_authorization" {
  type        = bool
  description = "Use GitHub App Device Flow authorization stored in this project instead of product-owned App keys."
  default     = false
}

variable "twilio_webhook_keys_version" {
  type        = string
  description = "Version of the shared signing keys secret to mount. Set a new version number to roll out rotated keys."
  default     = "latest"
}
