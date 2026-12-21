data "google_storage_project_service_account" "storage" {
  project    = var.project_id
  depends_on = [google_project_service.support]
}

resource "google_project_iam_member" "storage_events" {
  project = var.project_id
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:${data.google_storage_project_service_account.storage.email_address}"
}

resource "google_project_iam_member" "event_receiver" {
  project = var.project_id
  role    = "roles/eventarc.eventReceiver"
  member  = "serviceAccount:${google_service_account.support["events"].email}"
}

resource "google_eventarc_trigger" "audio" {
  count    = var.image == null ? 0 : 1
  project  = var.project_id
  name     = "${var.name}-audio"
  location = var.region

  matching_criteria {
    attribute = "type"
    value     = "google.cloud.storage.object.v1.finalized"
  }
  matching_criteria {
    attribute = "bucket"
    value     = google_storage_bucket.support["audio"].name
  }

  destination {
    cloud_run_service {
      service = google_cloud_run_v2_service.support["worker"].name
      region  = var.region
      path    = "/support/internal/audio-finalized"
    }
  }

  service_account = google_service_account.support["events"].email

  depends_on = [
    google_project_iam_member.storage_events, google_project_iam_member.event_receiver,
    google_cloud_run_v2_service_iam_member.worker,
  ]
}

resource "google_monitoring_alert_policy" "failures" {
  count                 = length(var.notification_channels) == 0 ? 0 : 1
  project               = var.project_id
  display_name          = "${var.name} support processing failures"
  combiner              = "OR"
  notification_channels = var.notification_channels

  conditions {
    display_name = "Support error"
    condition_matched_log {
      filter = <<-FILTER
        resource.type="cloud_run_revision"
        resource.labels.service_name=~"^${var.name}-(intake|worker|agent)$"
        jsonPayload.event=~"^support_(recording_failed|recording_absent|cleanup_failed|consent_write_failed|request_failed|voice_reply_failed|mail_failed)$"
      FILTER
    }
  }

  alert_strategy {
    auto_close = "1800s"
    notification_rate_limit {
      period = "300s"
    }
  }

  depends_on = [google_project_service.support]
}
