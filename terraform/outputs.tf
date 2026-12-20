output "artifact_repository" {
  value = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.support.repository_id}"
}

output "secret_ids" {
  value = { for slot, secret in google_secret_manager_secret.support : slot => secret.secret_id }
}

output "twilio_voice_webhook" {
  value = var.image == null ? null : "${local.public_url}/support/voice/inbound"
}

output "worker_url" {
  value = try(google_cloud_run_v2_service.support["worker"].uri, null)
}

output "agent_url" {
  value = try(google_cloud_run_v2_service.support["agent"].uri, null)
}

output "firestore_database" {
  value = google_firestore_database.support.name
}

output "buckets" {
  value = { for kind, bucket in google_storage_bucket.support : kind => bucket.name }
}

output "twilio_voice_prefix" {
  value       = "${local.public_url}/support/voice/"
  description = "Use as the narrow URL prefix for Twilio webhook signing Rules."
}

output "github_authorization_database" {
  value       = try(google_firestore_database.github_authorization[0].name, null)
  description = "Firestore database in this project for GitHub App user authorization."
}
