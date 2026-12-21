terraform {
  required_version = ">= 1.5"
}

variable "project_id" { type = string }
variable "twilio_account_sid" { type = string }
variable "image" {
  type    = string
  default = null
}
variable "agent_members" {
  type    = set(string)
  default = []
}
variable "operator_members" {
  type    = set(string)
  default = []
}
variable "notification_channels" {
  type    = list(string)
  default = []
}

variable "twilio_webhook_keys_version" {
  type    = string
  default = "latest"
}
variable "github_user_authorization" {
  type    = bool
  default = false
}
variable "enable_ai_voice" {
  type    = bool
  default = false
}
variable "enable_operator_forwarding" {
  type    = bool
  default = true
}
variable "enable_email" {
  type    = bool
  default = false
}
variable "enable_email_receiving" {
  type    = bool
  default = false
}
variable "email_provider" {
  type    = string
  default = "resend"
}
variable "sendgrid_forward_to" {
  type    = string
  default = null
}
variable "support_mailbox" {
  type    = string
  default = null
}
variable "resend_forward_to" {
  type    = string
  default = null
}
variable "enable_email_replies" {
  type    = bool
  default = false
}


module "support" {
  source = "../../terraform"

  project_id                  = var.project_id
  twilio_account_sid          = var.twilio_account_sid
  image                       = var.image
  agent_members               = var.agent_members
  operator_members            = var.operator_members
  notification_channels       = var.notification_channels
  github_user_authorization   = var.github_user_authorization
  enable_ai_voice             = var.enable_ai_voice
  enable_operator_forwarding  = var.enable_operator_forwarding
  email_provider              = var.email_provider
  sendgrid_forward_to         = var.sendgrid_forward_to
  enable_email                = var.enable_email
  enable_email_receiving      = var.enable_email_receiving
  support_mailbox             = var.support_mailbox
  resend_forward_to           = var.resend_forward_to
  enable_email_replies        = var.enable_email_replies
  twilio_webhook_keys_version = var.twilio_webhook_keys_version
}

output "support" {
  value = module.support
}
