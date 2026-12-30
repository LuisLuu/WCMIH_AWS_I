output "ec2_public_ip" {
  description = "Public IPv4 address of the Project V EC2 instance."
  value       = aws_instance.app.public_ip
}

output "app_url" {
  description = "Computed automatic HTTPS URL via sslip.io for the EC2 public IP."
  value       = "https://${replace(aws_instance.app.public_ip, ".", "-")}.sslip.io"
}

output "rds_endpoint" {
  description = "RDS PostgreSQL endpoint (host:port)."
  value       = aws_db_instance.postgres.endpoint
}

output "s3_bucket_name" {
  description = "Private Knowledge Vault S3 bucket name."
  value       = aws_s3_bucket.vault.bucket
}

output "iam_role_arn" {
  description = "ARN of the keyless ProjectV-EC2-Role attached to the EC2 instance."
  value       = aws_iam_role.ec2.arn
}

output "cloudwatch_log_group_name" {
  description = "CloudWatch Logs group name receiving production Docker container logs."
  value       = aws_cloudwatch_log_group.app.name
}

output "github_deploy_role_arn" {
  description = "ARN of the opt-in GitHub Actions OIDC deploy role (null when enable_github_oidc_deploy is false)."
  value       = var.enable_github_oidc_deploy ? aws_iam_role.github_deploy[0].arn : null
}
