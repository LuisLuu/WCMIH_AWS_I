variable "aws_region" {
  description = "AWS region for the Project V production stack."
  type        = string
  default     = "ap-southeast-1"
}

variable "project_name" {
  description = "Project name prefix used for tagging and resource naming."
  type        = string
  default     = "project-v"
}

variable "ssh_allowed_cidr" {
  description = "Optional CIDR block allowed to SSH (port 22) into the EC2 instance (e.g. x.x.x.x/32). Leave empty (default) to keep SSH closed and use AWS SSM Session Manager instead. Never 0.0.0.0/0."
  type        = string
  default     = ""

  validation {
    condition     = trimspace(var.ssh_allowed_cidr) == "" || (can(cidrhost(var.ssh_allowed_cidr, 0)) && trimspace(var.ssh_allowed_cidr) != "0.0.0.0/0")
    error_message = "ssh_allowed_cidr must be empty (SSH closed) or a valid CIDR block other than 0.0.0.0/0."
  }
}

variable "ssm_parameter_prefix" {
  description = "AWS SSM Parameter Store path prefix (without leading/trailing slashes) for production secrets."
  type        = string
  default     = "project-v/prod"

  validation {
    condition     = length(trimspace(var.ssm_parameter_prefix)) > 0 && !startswith(var.ssm_parameter_prefix, "/") && !endswith(var.ssm_parameter_prefix, "/")
    error_message = "ssm_parameter_prefix must be non-empty and must not start or end with '/'."
  }
}

variable "ec2_key_name" {
  description = "Optional existing AWS EC2 key pair name for SSH access."
  type        = string
  default     = null
}

variable "ec2_instance_type" {
  description = "EC2 instance type for running Project V (api + web)."
  type        = string
  default     = "t3.micro"
}

variable "ec2_root_volume_size_gb" {
  description = "Root EBS volume size (GiB) for the EC2 instance."
  type        = number
  default     = 20
}

variable "s3_bucket_name" {
  description = "Globally unique name for the private Knowledge Vault S3 bucket."
  type        = string
}

variable "s3_force_destroy" {
  description = "Allow Terraform to destroy the S3 bucket even when it still contains objects (use true only for ephemeral/teardown environments)."
  type        = bool
  default     = false
}

variable "kms_key_arn" {
  description = "Optional AWS KMS key ARN for API Key Ring envelope encryption. When set, grants least-privilege kms:GenerateDataKey and kms:Decrypt to ProjectV-EC2-Role."
  type        = string
  default     = null
}

variable "db_identifier" {
  description = "RDS PostgreSQL DB instance identifier."
  type        = string
  default     = "project-v-db"
}

variable "db_name" {
  description = "Initial PostgreSQL database name."
  type        = string
  default     = "postgres"
}

variable "db_username" {
  description = "Master username for RDS PostgreSQL."
  type        = string
  default     = "postgres"
}

variable "db_password" {
  description = "Master password for RDS PostgreSQL (supply via terraform.tfvars or TF_VAR_db_password; never commit)."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.db_password) >= 16
    error_message = "db_password must be at least 16 characters long."
  }
}

variable "db_instance_class" {
  description = "RDS PostgreSQL instance class."
  type        = string
  default     = "db.t4g.micro"
}

variable "db_engine_version" {
  description = "RDS PostgreSQL major/minor engine version (pgvector supported on PostgreSQL 15+)."
  type        = string
  default     = "16"
}

variable "db_allocated_storage" {
  description = "Allocated gp3 storage in GiB for RDS PostgreSQL."
  type        = number
  default     = 20
}

variable "db_backup_retention_period" {
  description = "Automated RDS backup retention period in days (0 disables automated backups for low-cost teardown)."
  type        = number
  default     = 0
}

variable "db_skip_final_snapshot" {
  description = "Skip final RDS snapshot on terraform destroy (set true for clean teardown with zero ongoing snapshot storage cost)."
  type        = bool
  default     = false
}

variable "release_repo" {
  description = "GitHub repository (owner/repo) from which EC2 user_data fetches docker-compose.release.yml and .env.prod.example."
  type        = string
  default     = "LuisLuu/WCMIH_AWS_I"
}

variable "release_ref" {
  description = "Git branch or release tag used by EC2 user_data when fetching docker-compose.release.yml."
  type        = string
  default     = "main"
}

variable "cloudwatch_log_group_name" {
  description = "CloudWatch Logs group name for production Docker container logs."
  type        = string
  default     = "/project-v/prod"
}

variable "cloudwatch_log_retention_days" {
  description = "Retention period in days for the production CloudWatch log group (default 7 to stay inside AWS Free Tier)."
  type        = number
  default     = 7
}

variable "enable_github_oidc_deploy" {
  description = "Opt-in flag to provision the least-privilege GitHub Actions OIDC deploy role for zero-SSH SSM deployments."
  type        = bool
  default     = false
}

variable "github_repo" {
  description = "GitHub repository (owner/repo) trusted to assume the GitHub Actions OIDC deploy role."
  type        = string
  default     = "LuisLuu/WCMIH_AWS_I"
}

variable "github_oidc_provider_arn" {
  description = "Optional ARN of an existing GitHub Actions IAM OIDC provider in this AWS account. Leave null to create one when enable_github_oidc_deploy is true."
  type        = string
  default     = null
}

variable "enable_elastic_ip" {
  description = "Opt-in flag to allocate and attach a static AWS Elastic IP to the Project V EC2 instance for stable DNS A records."
  type        = bool
  default     = false
}

variable "custom_domain" {
  description = "Optional custom production hostname for Caddy auto-TLS (e.g. \"app.projectv.ai\" — no protocol or trailing slash). Leave empty to fall back to automatic <ip>.sslip.io."
  type        = string
  default     = ""

  validation {
    condition     = trimspace(var.custom_domain) == "" || (!can(regex("://", var.custom_domain)) && !can(regex("[/\\s]", trimspace(var.custom_domain))))
    error_message = "custom_domain must be empty or a bare hostname without protocol (e.g. https://), path/trailing slash, or whitespace."
  }
}

variable "production_mode" {
  description = "Opt-in flag enabling production RDS safety guardrails (7-day automated backups, deletion protection, and final snapshot on destroy). Keep false for $0 demo teardowns."
  type        = bool
  default     = false
}
