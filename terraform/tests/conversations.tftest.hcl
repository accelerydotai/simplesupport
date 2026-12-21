# Exercise the packaged module without Google credentials or a live project.
mock_provider "google" {
  mock_data "google_project" {
    defaults = { number = "123456789001" }
  }
}

variables {
  project_id         = "demo-simplesupport"
  twilio_account_sid = "AC11111111111111111111111111111111"
  image              = "us-central1-docker.pkg.dev/demo-simplesupport/phonesupport/app:test"
}

run "operator_defaults" {
  command = plan

  assert {
    condition = (
      contains(keys(output.secret_ids), "forwarding") &&
      !contains(keys(output.secret_ids), "resend-api-key") &&
      !contains(keys(google_service_account.support), "mail") &&
      !contains(keys(google_cloud_run_v2_service_iam_member.worker), "intake") &&
      !contains(keys(google_project_iam_member.firestore), "agent")
    )
    error_message = "Existing operator deployments must work without a sender or extra agent and connector permissions."
  }
}

run "ai_without_inbox" {
  command = plan
  variables {
    enable_ai_voice            = true
    enable_operator_forwarding = false
    enable_agent               = false
  }
  assert {
    condition = (
      contains(keys(google_cloud_run_v2_service_iam_member.worker), "intake") &&
      !contains(keys(output.secret_ids), "forwarding") &&
      !contains(keys(google_cloud_run_v2_service.support), "agent") &&
      !contains(keys(google_cloud_run_v2_service_iam_member.worker), "mail")
    )
    error_message = "AI-only products need private worker invocation and no operator or mail credentials."
  }
}

run "send_only" {
  command = plan

  variables {
    enable_email    = true
    support_mailbox = "help@product.example"
  }

  assert {
    condition = (
      local.runtime_env.worker.SUPPORT_MAILBOX == "help@product.example" &&
      local.credential_slots["resend-api-key"].role == "worker" &&
      !contains(keys(output.secret_ids), "resend-reply-key") &&
      output.resend_webhook == null
    )
    error_message = "Verification-only deployments need just the worker's sending key."
  }
}

run "direct_receiving" {
  command = plan

  variables {
    enable_email           = true
    enable_email_receiving = true
    enable_email_replies   = true
    support_mailbox        = "Team+Desk@product.example"
  }

  assert {
    condition = (
      alltrue([for role in ["agent", "worker", "intake"] : local.runtime_env[role].SUPPORT_MAILBOX == "team+desk@product.example"]) &&
      endswith(output.resend_webhook, "/support/email/resend") &&
      length(google_cloud_tasks_queue.mail) == 1 &&
      !contains(keys(local.runtime_env.intake), "SUPPORT_RESEND_FORWARD_TO") &&
      local.runtime_env.intake.SUPPORT_RESEND_RECEIVING == "true" &&
      local.runtime_env.worker.SUPPORT_RESEND_RECEIVING == "true" &&
      local.credential_slots["resend-api-key"].role == "worker" &&
      local.credential_slots["resend-webhook-secret"].role == "intake" &&
      local.credential_slots["resend-reply-key"].role == "agent"
    )
    error_message = "Direct receiving uses the configured mailbox and separates provider privileges."
  }
}

run "forwarded_receiving_bootstrap" {
  command = plan

  variables {
    image                  = null
    enable_email           = true
    enable_email_receiving = true
    support_mailbox        = "help@product.example"
    resend_forward_to      = "team@your-team.resend.app"
  }

  assert {
    condition = (
      endswith(output.resend_webhook, "/support/email/resend") &&
      contains(keys(output.secret_ids), "resend-webhook-secret") &&
      alltrue([for role in ["intake", "worker"] : local.runtime_env[role].SUPPORT_RESEND_FORWARD_TO == var.resend_forward_to]) &&
      length(google_cloud_run_v2_service.support) == 0
    )
    error_message = "Bootstrap should provide the webhook URL and exact forwarding destination."
  }
}

run "reject_missing_mailbox" {
  command = plan
  variables {
    enable_email = true
  }
  expect_failures = [terraform_data.email_configuration]
}

run "reject_invalid_mailbox" {
  command = plan
  variables {
    support_mailbox = "invalid"
  }
  expect_failures = [var.support_mailbox]
}

run "reject_forwarding_to_same_address" {
  command = plan
  variables {
    enable_email           = true
    enable_email_receiving = true
    support_mailbox        = "Help@product.example"
    resend_forward_to      = "help@product.example"
  }
  expect_failures = [terraform_data.email_configuration]
}

run "experimental_sendgrid" {
  command = plan
  variables {
    enable_email           = true
    enable_email_receiving = true
    enable_email_replies   = true
    email_provider         = "sendgrid"
    support_mailbox        = "help@product.example"
    sendgrid_forward_to    = "help@parse.product.example"
  }

  assert {
    condition = (
      output.resend_webhook == null &&
      endswith(output.sendgrid_webhook, "/support/email/sendgrid") &&
      length(google_cloud_tasks_queue.mail) == 1 &&
      local.runtime_env.intake.SUPPORT_SENDGRID_FORWARD_TO == var.sendgrid_forward_to &&
      alltrue([for role in ["agent", "worker", "intake"] : local.runtime_env[role].SUPPORT_MAIL_PROVIDER == "sendgrid"]) &&
      alltrue([for role in ["worker", "intake"] : local.runtime_env[role].SUPPORT_SENDGRID_RECEIVING == "true"]) &&
      local.credential_slots["sendgrid-webhook-public-key"].role == "intake" &&
      local.credential_slots["sendgrid-api-key"].role == "worker" &&
      local.credential_slots["sendgrid-reply-key"].role == "agent" &&
      !contains(keys(output.secret_ids), "resend-api-key")
    )
    error_message = "SendGrid must use the existing private mail queue and isolated provider credentials."
  }
}

run "reject_forwarding_for_wrong_provider" {
  command = plan
  variables {
    enable_email           = true
    enable_email_receiving = true
    support_mailbox        = "help@product.example"
    sendgrid_forward_to    = "help@parse.product.example"
  }
  expect_failures = [terraform_data.email_configuration]
}
