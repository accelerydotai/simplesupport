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

module "support" {
  source = "../../terraform"

  project_id            = var.project_id
  twilio_account_sid    = var.twilio_account_sid
  image                 = var.image
  agent_members         = var.agent_members
  operator_members      = var.operator_members
  notification_channels = var.notification_channels
}

output "support" {
  value = module.support
}
