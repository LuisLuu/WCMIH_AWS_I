data "aws_iam_policy_document" "ec2_assume_role" {
  statement {
    sid     = "AllowEC2AssumeRole"
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "ec2" {
  name               = "ProjectV-EC2-Role"
  description        = "Keyless IAM role for Project V EC2 host (least-privilege S3 Knowledge Vault access)"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume_role.json
}

data "aws_iam_policy_document" "vault_access" {
  statement {
    sid    = "KnowledgeVaultS3Objects"
    effect = "Allow"
    actions = [
      "s3:PutObject",
      "s3:DeleteObject",
    ]
    resources = ["${aws_s3_bucket.vault.arn}/*"]
  }

  dynamic "statement" {
    for_each = var.kms_key_arn != null && trimspace(var.kms_key_arn) != "" ? [1] : []

    content {
      sid    = "KeyRingEnvelopeEncryption"
      effect = "Allow"
      actions = [
        "kms:GenerateDataKey",
        "kms:Decrypt",
      ]
      resources = [var.kms_key_arn]
    }
  }
}

resource "aws_iam_role_policy" "vault_access" {
  name   = "ProjectV-Vault-LeastPrivilege"
  role   = aws_iam_role.ec2.id
  policy = data.aws_iam_policy_document.vault_access.json
}

resource "aws_iam_role_policy_attachment" "ssm_managed_instance_core" {
  role       = aws_iam_role.ec2.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

data "aws_iam_policy_document" "ssm_parameters" {
  statement {
    sid    = "ReadProductionSSMParameters"
    effect = "Allow"
    actions = [
      "ssm:GetParametersByPath",
      "ssm:GetParameter",
    ]
    resources = [
      "arn:aws:ssm:${var.aws_region}:*:parameter/${var.ssm_parameter_prefix}/*",
    ]
  }
}

resource "aws_iam_role_policy" "ssm_parameters" {
  name   = "ProjectV-SSM-Parameters-LeastPrivilege"
  role   = aws_iam_role.ec2.id
  policy = data.aws_iam_policy_document.ssm_parameters.json
}

resource "aws_iam_instance_profile" "ec2" {
  name = "ProjectV-EC2-Instance-Profile"
  role = aws_iam_role.ec2.name
}

# ------------------------------------------------------------------------------
# Opt-in GitHub Actions OIDC Deploy Role (Zero-SSH SSM Run Command CD)
# ------------------------------------------------------------------------------

locals {
  create_github_oidc_provider = var.enable_github_oidc_deploy && (
    var.github_oidc_provider_arn == null || trimspace(var.github_oidc_provider_arn) == ""
  )
  github_oidc_provider_arn = var.enable_github_oidc_deploy ? (
    local.create_github_oidc_provider
    ? aws_iam_openid_connect_provider.github[0].arn
    : trimspace(var.github_oidc_provider_arn)
  ) : null
}

resource "aws_iam_openid_connect_provider" "github" {
  count = local.create_github_oidc_provider ? 1 : 0

  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
  thumbprint_list = [
    "6938fd4d98bab03faadb97b34396831e3780aea1",
    "1c58a3a8518e8759bf075b76b750d4f2df264fcd",
  ]
}

data "aws_iam_policy_document" "github_deploy_assume_role" {
  count = var.enable_github_oidc_deploy ? 1 : 0

  statement {
    sid     = "AllowGitHubActionsOIDC"
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [local.github_oidc_provider_arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringLike"
      variable = "token.actions.githubusercontent.com:sub"
      values = [
        "repo:${var.github_repo}:ref:refs/heads/main",
        "repo:${var.github_repo}:ref:refs/tags/v*",
      ]
    }
  }
}

resource "aws_iam_role" "github_deploy" {
  count = var.enable_github_oidc_deploy ? 1 : 0

  name               = "ProjectV-GitHubActions-Deploy-Role"
  description        = "Least-privilege GitHub Actions OIDC role for zero-SSH SSM Run Command deploys to Project V EC2"
  assume_role_policy = data.aws_iam_policy_document.github_deploy_assume_role[0].json
}

data "aws_iam_policy_document" "github_deploy_ssm" {
  count = var.enable_github_oidc_deploy ? 1 : 0

  statement {
    sid       = "AllowSendCommandRunShellScript"
    effect    = "Allow"
    actions   = ["ssm:SendCommand"]
    resources = ["arn:aws:ssm:${var.aws_region}::document/AWS-RunShellScript"]
  }

  statement {
    sid       = "AllowSendCommandTaggedInstances"
    effect    = "Allow"
    actions   = ["ssm:SendCommand"]
    resources = ["arn:aws:ec2:${var.aws_region}:*:instance/*"]

    condition {
      test     = "StringEquals"
      variable = "ssm:resourceTag/Project"
      values   = ["project-v"]
    }
  }

  statement {
    sid    = "AllowReadDeploymentStatus"
    effect = "Allow"
    actions = [
      "ssm:GetCommandInvocation",
      "ec2:DescribeInstances",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "github_deploy_ssm" {
  count = var.enable_github_oidc_deploy ? 1 : 0

  name   = "ProjectV-GitHubActions-SSM-Deploy"
  role   = aws_iam_role.github_deploy[0].id
  policy = data.aws_iam_policy_document.github_deploy_ssm[0].json
}
