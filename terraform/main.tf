data "google_project" "support" {
  project_id = var.project_id
}

locals {
  services         = toset(var.enable_agent ? ["intake", "worker", "agent"] : ["intake", "worker"])
  resend_inbound   = var.enable_email_receiving && var.email_provider == "resend"
  sendgrid_inbound = var.enable_email_receiving && var.email_provider == "sendgrid"
  public_url = trimsuffix(coalesce(
    var.public_url, "https://${var.name}-intake-${data.google_project.support.number}.${var.region}.run.app"
  ), "/")
  use_github_user_authorization = var.enable_github && var.github_user_authorization
  use_product_github_app        = var.enable_github && !var.github_user_authorization
  agent_email                   = var.enable_agent && var.enable_email_replies
  email_api_env                 = var.email_provider == "sendgrid" ? "SUPPORT_SENDGRID_API_KEY" : "SUPPORT_RESEND_API_KEY"
  credential_slots = merge(
    {
      twilio-webhook-keys = { role = "intake", env = "SUPPORT_TWILIO_WEBHOOK_KEYS" }
      twilio-media        = { role = "worker", env = "SUPPORT_TWILIO_MEDIA" }
      openai-api-key      = { role = "worker", env = "SUPPORT_OPENAI_API_KEY" }
    },
    var.enable_operator_forwarding ? { forwarding = { role = "intake", env = "SUPPORT_FORWARDING" } } : {},
    var.enable_email ? { ("${var.email_provider}-api-key") = { role = "worker", env = local.email_api_env } } : {},
    local.resend_inbound ? { resend-webhook-secret = { role = "intake", env = "SUPPORT_RESEND_WEBHOOK_SECRET" } } : {},
    local.sendgrid_inbound ? { sendgrid-webhook-public-key = { role = "intake", env = "SUPPORT_SENDGRID_WEBHOOK_PUBLIC_KEY" } } : {},
    local.agent_email ? { ("${var.email_provider}-reply-key") = { role = "agent", env = local.email_api_env } } : {},
    local.use_product_github_app ? { github-worker = { role = "worker", env = "SUPPORT_GITHUB_APP" } } : {},
    local.use_product_github_app && var.enable_agent ? { github-agent = { role = "agent", env = "SUPPORT_GITHUB_APP" } } : {},
  )
  github_env = local.use_github_user_authorization ? {
    SUPPORT_PROJECT              = var.project_id
    SUPPORT_GITHUB_AUTH_DATABASE = google_firestore_database.github_authorization[0].name
  } : {}
  mailbox_env             = var.support_mailbox == null ? {} : { SUPPORT_MAILBOX = lower(var.support_mailbox) }
  forwarding_env          = var.resend_forward_to == null ? {} : { SUPPORT_RESEND_FORWARD_TO = var.resend_forward_to }
  sendgrid_env            = var.email_provider == "sendgrid" ? { SUPPORT_MAIL_PROVIDER = "sendgrid" } : {}
  sendgrid_forwarding_env = var.sendgrid_forward_to == null ? {} : { SUPPORT_SENDGRID_FORWARD_TO = var.sendgrid_forward_to }
  receiving_env = merge(
    local.resend_inbound ? { SUPPORT_RESEND_RECEIVING = "true" } : {},
    local.sendgrid_inbound ? { SUPPORT_SENDGRID_RECEIVING = "true" } : {},
  )
  runtime_env = {
    intake = merge({
      SUPPORT_PROJECT        = var.project_id
      SUPPORT_REGION         = var.region
      SUPPORT_DATABASE       = google_firestore_database.support.name
      SUPPORT_QUEUE          = google_cloud_tasks_queue.recordings.name
      SUPPORT_PUBLIC_URL     = local.public_url
      SUPPORT_WORKER_URL     = "https://${var.name}-worker-${data.google_project.support.number}.${var.region}.run.app"
      SUPPORT_TASK_CALLER    = google_service_account.support["tasks"].email
      SUPPORT_TWILIO_ACCOUNT = var.twilio_account_sid
    }, var.enable_email_receiving ? { SUPPORT_MAIL_QUEUE = google_cloud_tasks_queue.mail[0].name } : {}, local.mailbox_env, local.receiving_env, local.forwarding_env, local.sendgrid_env, local.sendgrid_forwarding_env)
    worker = merge({
      SUPPORT_TRUST_CLOUD_RUN_IAM = "true"
      SUPPORT_PUBLIC_URL          = local.public_url
      SUPPORT_PROJECT             = var.project_id
      SUPPORT_DATABASE            = google_firestore_database.support.name
      SUPPORT_AUDIO_BUCKET        = google_storage_bucket.support["audio"].name
      SUPPORT_TRANSCRIPTS_BUCKET  = google_storage_bucket.support["transcripts"].name
      SUPPORT_TWILIO_ACCOUNT      = var.twilio_account_sid
    }, local.mailbox_env, local.receiving_env, local.forwarding_env, local.sendgrid_env)
    agent = merge({
      SUPPORT_TRUST_CLOUD_RUN_IAM = "true"
      SUPPORT_PROJECT             = var.project_id
      SUPPORT_DATABASE            = google_firestore_database.support.name
    }, local.mailbox_env, local.sendgrid_env)
  }
}

resource "terraform_data" "email_configuration" {
  count = var.enable_email || var.enable_email_receiving || var.enable_email_replies || var.resend_forward_to != null || var.sendgrid_forward_to != null ? 1 : 0

  lifecycle {
    precondition {
      condition     = var.enable_email && var.support_mailbox != null
      error_message = "Enable email and supply support_mailbox for delivery."
    }
    precondition {
      condition     = !var.enable_email_replies || (var.enable_agent && var.enable_email_receiving)
      error_message = "Email replies require the agent and inbound email."
    }
    precondition {
      condition     = var.resend_forward_to == null ? true : local.resend_inbound && var.resend_forward_to != try(lower(var.support_mailbox), "")
      error_message = "Forwarding requires Resend receiving and a destination different from support_mailbox."
    }
    precondition {
      condition     = var.sendgrid_forward_to == null ? true : local.sendgrid_inbound && lower(var.sendgrid_forward_to) != try(lower(var.support_mailbox), "")
      error_message = "SendGrid forwarding requires SendGrid receiving and a destination different from support_mailbox."
    }
  }
}

resource "google_project_service" "support" {
  for_each = toset([
    "artifactregistry.googleapis.com", "cloudtasks.googleapis.com", "eventarc.googleapis.com",
    "firestore.googleapis.com", "iam.googleapis.com", "iamcredentials.googleapis.com", "logging.googleapis.com",
    "monitoring.googleapis.com", "pubsub.googleapis.com", "run.googleapis.com",
    "secretmanager.googleapis.com", "storage.googleapis.com",
  ])
  project            = var.project_id
  service            = each.key
  disable_on_destroy = false
}

resource "google_artifact_registry_repository" "support" {
  project       = var.project_id
  location      = var.region
  repository_id = var.name
  format        = "DOCKER"

  depends_on = [google_project_service.support]
}

resource "google_service_account" "support" {
  for_each   = setunion(local.services, toset(["tasks", "events"]))
  project    = var.project_id
  account_id = "${var.name}-${each.key}"

  depends_on = [google_project_service.support]
}

resource "google_firestore_database" "support" {
  project                           = var.project_id
  name                              = var.name
  location_id                       = var.region
  type                              = "FIRESTORE_NATIVE"
  concurrency_mode                  = "PESSIMISTIC"
  delete_protection_state           = "DELETE_PROTECTION_ENABLED"
  point_in_time_recovery_enablement = "POINT_IN_TIME_RECOVERY_ENABLED"

  depends_on = [google_project_service.support]
}

resource "google_firestore_backup_schedule" "consent" {
  project   = var.project_id
  database  = google_firestore_database.support.name
  retention = "2419200s"

  daily_recurrence {}
}

resource "google_firestore_field" "voice_session_expiry" {
  project    = var.project_id
  database   = google_firestore_database.support.name
  collection = "supportVoiceSessions"
  field      = "purgeAt"

  ttl_config {}
  index_config {}
}

resource "google_project_iam_member" "firestore" {
  for_each = var.enable_email ? local.services : toset(["intake", "worker"])
  project  = var.project_id
  role     = "roles/datastore.user"
  member   = "serviceAccount:${google_service_account.support[each.key].email}"

  condition {
    title      = "${var.name}-database"
    expression = "resource.name == 'projects/${var.project_id}/databases/${google_firestore_database.support.name}'"
  }
}

resource "google_firestore_database" "github_authorization" {
  count                   = local.use_github_user_authorization ? 1 : 0
  project                 = var.project_id
  name                    = "${var.name}-github-auth"
  location_id             = var.region
  type                    = "FIRESTORE_NATIVE"
  concurrency_mode        = "PESSIMISTIC"
  delete_protection_state = "DELETE_PROTECTION_ENABLED"

  depends_on = [google_project_service.support]
}

resource "google_project_iam_member" "github_authorization" {
  for_each = local.use_github_user_authorization ? setsubtract(local.services, toset(["intake"])) : toset([])
  project  = var.project_id
  role     = "roles/datastore.user"
  member   = "serviceAccount:${google_service_account.support[each.key].email}"

  condition {
    title      = "${var.name}-github-auth-database"
    expression = "resource.name == 'projects/${var.project_id}/databases/${google_firestore_database.github_authorization[0].name}'"
  }
}

resource "google_storage_bucket" "support" {
  for_each                    = toset(["audio", "transcripts"])
  project                     = var.project_id
  location                    = var.region
  name                        = "${data.google_project.support.number}-${var.name}-${each.key}"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  versioning {
    enabled = each.key == "transcripts"
  }

  soft_delete_policy {
    retention_duration_seconds = each.key == "audio" ? 0 : 604800
  }

  dynamic "lifecycle_rule" {
    for_each = each.key == "audio" ? [30] : []
    content {
      action {
        type = "Delete"
      }
      condition {
        age = lifecycle_rule.value
      }
    }
  }

  depends_on = [google_project_service.support]
}

resource "google_storage_bucket_iam_member" "worker" {
  for_each = {
    for pair in setproduct(toset(["audio", "transcripts"]), toset(["roles/storage.objectViewer", "roles/storage.objectCreator"])) :
    join("-", pair) => { bucket = pair[0], role = pair[1] }
  }
  bucket = google_storage_bucket.support[each.value.bucket].name
  role   = each.value.role
  member = "serviceAccount:${google_service_account.support["worker"].email}"
}

resource "google_secret_manager_secret" "support" {
  for_each  = local.credential_slots
  project   = var.project_id
  secret_id = "${var.name}-${each.key}"
  replication {
    auto {}
  }

  depends_on = [google_project_service.support]
}

resource "google_secret_manager_secret_iam_member" "runtime" {
  for_each  = local.credential_slots
  project   = var.project_id
  secret_id = google_secret_manager_secret.support[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.support[each.value.role].email}"
}

resource "google_cloud_tasks_queue" "recordings" {
  project  = var.project_id
  location = var.region
  name     = "${var.name}-recordings"

  rate_limits {
    max_concurrent_dispatches = 5
    max_dispatches_per_second = 5
  }
  retry_config {
    max_attempts       = 100
    max_retry_duration = "86400s"
    min_backoff        = "10s"
    max_backoff        = "900s"
    max_doublings      = 6
  }

  depends_on = [google_project_service.support]
}

resource "google_cloud_tasks_queue_iam_member" "intake" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_tasks_queue.recordings.name
  role     = "roles/cloudtasks.enqueuer"
  member   = "serviceAccount:${google_service_account.support["intake"].email}"
}

resource "google_cloud_tasks_queue" "mail" {
  count    = var.enable_email_receiving ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = "${var.name}-mail"


  rate_limits {
    max_concurrent_dispatches = 2
    max_dispatches_per_second = 2
  }
  retry_config {
    max_attempts       = 100
    max_retry_duration = "86400s"
    min_backoff        = "10s"
    max_backoff        = "900s"
    max_doublings      = 6
  }
  depends_on = [google_project_service.support]
}

resource "google_cloud_tasks_queue_iam_member" "mail" {
  count    = var.enable_email_receiving ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_tasks_queue.mail[0].name
  role     = "roles/cloudtasks.enqueuer"
  member   = "serviceAccount:${google_service_account.support["intake"].email}"
}

resource "google_service_account_iam_member" "task_token" {
  for_each = {
    intake = "serviceAccount:${google_service_account.support["intake"].email}"
    tasks  = "serviceAccount:service-${data.google_project.support.number}@gcp-sa-cloudtasks.iam.gserviceaccount.com"
  }
  service_account_id = google_service_account.support["tasks"].name
  role               = "roles/iam.serviceAccountUser"
  member             = each.value
}

resource "google_cloud_run_v2_service" "support" {
  for_each             = var.image == null ? toset([]) : local.services
  project              = var.project_id
  name                 = "${var.name}-${each.key}"
  location             = var.region
  ingress              = "INGRESS_TRAFFIC_ALL"
  invoker_iam_disabled = each.key == "intake"
  deletion_protection  = true

  template {
    service_account                  = google_service_account.support[each.key].email
    timeout                          = each.key == "worker" ? "900s" : "60s"
    max_instance_request_concurrency = each.key == "worker" ? 1 : 20

    scaling {
      max_instance_count = 10
    }

    containers {
      image = var.image
      resources {
        limits = {
          cpu    = "1"
          memory = each.key == "worker" ? "1Gi" : "512Mi"
        }
      }

      env {
        name  = "SUPPORT_ROLE"
        value = each.key
      }
      dynamic "env" {
        for_each = merge(local.runtime_env[each.key], each.key == "intake" ? {} : local.github_env)
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = {
          for slot, config in local.credential_slots : slot => config.env
          if config.role == each.key
        }
        content {
          name = env.value
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.support[env.key].secret_id
              version = env.key == "twilio-webhook-keys" ? var.twilio_webhook_keys_version : "latest"
            }
          }
        }
      }
    }
  }

  depends_on = [
    google_secret_manager_secret_iam_member.runtime, google_cloud_tasks_queue_iam_member.intake,
    google_service_account_iam_member.task_token, google_storage_bucket_iam_member.worker,
    google_project_iam_member.firestore, google_project_iam_member.github_authorization,
    google_cloud_tasks_queue_iam_member.mail,
  ]
}

resource "google_cloud_run_v2_service_iam_member" "worker" {
  for_each = var.image == null ? {} : merge(
    {
      tasks  = "serviceAccount:${google_service_account.support["tasks"].email}"
      events = "serviceAccount:${google_service_account.support["events"].email}"
    },
    var.enable_ai_voice || var.enable_email ? {
      intake = "serviceAccount:${google_service_account.support["intake"].email}"
    } : {},
    { for member in var.operator_members : member => member },
  )
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.support["worker"].name
  role     = "roles/run.invoker"
  member   = each.value
}

resource "google_cloud_run_v2_service_iam_member" "agent" {
  for_each = var.image == null || !var.enable_agent ? toset([]) : var.agent_members
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.support["agent"].name
  role     = "roles/run.invoker"
  member   = each.value
}
