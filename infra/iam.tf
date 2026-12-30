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
