data "aws_ami" "ubuntu_24_04" {
  most_recent = true
  owners      = ["099720109477"] # Canonical

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }

  filter {
    name   = "architecture"
    values = ["x86_64"]
  }
}

resource "aws_instance" "app" {
  ami                         = data.aws_ami.ubuntu_24_04.id
  instance_type               = var.ec2_instance_type
  key_name                    = var.ec2_key_name
  vpc_security_group_ids      = [aws_security_group.ec2.id]
  iam_instance_profile        = aws_iam_instance_profile.ec2.name
  associate_public_ip_address = true

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.ec2_root_volume_size_gb
    encrypted             = true
    delete_on_termination = true
  }

  user_data = <<-EOF
    #!/usr/bin/env bash
    set -euo pipefail

    export DEBIAN_FRONTEND=noninteractive
    apt-get update -y
    apt-get install -y ca-certificates curl gnupg jq unzip

    # Install AWS CLI v2 (Ubuntu 24.04 dropped distro awscli from apt)
    if ! command -v aws >/dev/null 2>&1; then
      curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o /tmp/awscliv2.zip
      unzip -q /tmp/awscliv2.zip -d /tmp
      /tmp/aws/install --update
      rm -rf /tmp/aws /tmp/awscliv2.zip
    fi

    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
    chmod a+r /etc/apt/keyrings/docker.gpg

    . /etc/os-release
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $${VERSION_CODENAME} stable" \
      > /etc/apt/sources.list.d/docker.list

    apt-get update -y
    apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    systemctl enable --now docker
    usermod -aG docker ubuntu

    mkdir -p /opt/project-v
    curl -fsSL "https://raw.githubusercontent.com/${var.release_repo}/${var.release_ref}/.env.prod.example" \
      -o /opt/project-v/.env.prod.example || true

    cat <<'SYNC_SCRIPT_EOF' > /opt/project-v/sync-and-up.sh
    #!/usr/bin/env bash
    set -euo pipefail

    APP_DIR="/opt/project-v"
    ENV_FILE="$APP_DIR/.env.prod"
    COMPOSE_FILE="$APP_DIR/docker-compose.release.yml"
    COMPOSE_AWS_FILE="$APP_DIR/docker-compose.aws.yml"
    AWS_REGION="${var.aws_region}"
    SSM_PATH="/${var.ssm_parameter_prefix}/"
    S3_BUCKET="${aws_s3_bucket.vault.bucket}"
    CLOUDWATCH_LOG_GROUP="${aws_cloudwatch_log_group.app.name}"
    RDS_ENDPOINT="${aws_db_instance.postgres.endpoint}"
    DB_USERNAME="${var.db_username}"
    DB_NAME="${var.db_name}"
    RELEASE_REPO="${var.release_repo}"
    RELEASE_REF="${var.release_ref}"
    DEFAULT_GHCR_OWNER="${lower(split("/", var.release_repo)[0])}"
    KMS_KEY_ARN="${var.kms_key_arn != null ? var.kms_key_arn : ""}"
    CUSTOM_DOMAIN="${local.custom_domain}"
    CLI_IMAGE_TAG="$${1:-}"

    mkdir -p "$APP_DIR"

    echo "[sync-and-up] Querying SSM Parameter Store under $SSM_PATH in $AWS_REGION..."
    if ! SSM_JSON=$(aws ssm get-parameters-by-path \
      --region "$AWS_REGION" \
      --path "$SSM_PATH" \
      --recursive \
      --with-decryption \
      --output json 2>&1); then
      echo "[sync-and-up] SSM parameters are not accessible or not seeded yet ($SSM_PATH): $SSM_JSON"
      echo "[sync-and-up] Run infra/scripts/seed-ssm.ps1 and then re-run /opt/project-v/sync-and-up.sh."
      exit 0
    fi

    PARAM_COUNT=$(printf '%s' "$SSM_JSON" | jq '.Parameters | length')
    if [ "$PARAM_COUNT" -eq 0 ]; then
      echo "[sync-and-up] No SSM parameters found under $SSM_PATH yet."
      echo "[sync-and-up] Seed secrets via infra/scripts/seed-ssm.ps1 and re-run /opt/project-v/sync-and-up.sh."
      exit 0
    fi

    SSM_MAP=$(printf '%s' "$SSM_JSON" | jq -c '
      reduce .Parameters[] as $p ({};
        . + { (($p.Name | split("/") | last)): ($p.Value | gsub("\r$"; "")) }
      )
    ')

    DB_PASSWORD=$(printf '%s' "$SSM_MAP" | jq -r '.DB_PASSWORD // empty')
    if [ -z "$DB_PASSWORD" ]; then
      echo "[sync-and-up] Required SSM parameter $${SSM_PATH}DB_PASSWORD is not seeded yet."
      echo "[sync-and-up] Seed secrets via infra/scripts/seed-ssm.ps1 and re-run /opt/project-v/sync-and-up.sh."
      exit 0
    fi

    SSM_APP_DOMAIN=$(printf '%s' "$SSM_MAP" | jq -r '.APP_DOMAIN // empty')
    if [ -n "$CUSTOM_DOMAIN" ]; then
      APP_DOMAIN="$CUSTOM_DOMAIN"
    elif [ -n "$SSM_APP_DOMAIN" ]; then
      APP_DOMAIN="$SSM_APP_DOMAIN"
    else
      # Resolve public IP via IMDSv2 for automatic sslip.io HTTPS domain
      IMDS_TOKEN=$(curl -fsSL -X PUT "http://169.254.169.254/latest/api/token" \
        -H "X-aws-ec2-metadata-token-ttl-seconds: 21600" || true)
      PUBLIC_IP=""
      if [ -n "$IMDS_TOKEN" ]; then
        PUBLIC_IP=$(curl -fsSL -H "X-aws-ec2-metadata-token: $IMDS_TOKEN" \
          "http://169.254.169.254/latest/meta-data/public-ipv4" || true)
      fi

      if [ -n "$PUBLIC_IP" ]; then
        APP_DOMAIN="$(printf '%s' "$PUBLIC_IP" | tr '.' '-').sslip.io"
      else
        APP_DOMAIN=":80"
      fi
    fi

    if [ "$APP_DOMAIN" = ":80" ]; then
      DEFAULT_ORIGIN="http://localhost"
    else
      DEFAULT_ORIGIN="https://$APP_DOMAIN"
    fi

    SSM_APP_URL=$(printf '%s' "$SSM_MAP" | jq -r '.APP_URL // empty')
    SSM_CLIENT_URL=$(printf '%s' "$SSM_MAP" | jq -r '.CLIENT_URL // empty')
    SSM_OAUTH_BASE=$(printf '%s' "$SSM_MAP" | jq -r '.OAUTH_CALLBACK_BASE_URL // empty')
    SSM_GHCR_OWNER=$(printf '%s' "$SSM_MAP" | jq -r '.GHCR_OWNER // empty')
    SSM_IMAGE_TAG=$(printf '%s' "$SSM_MAP" | jq -r '.IMAGE_TAG // empty')
    SSM_KMS_KEY_ID=$(printf '%s' "$SSM_MAP" | jq -r '.AWS_KMS_KEY_ID // empty')

    APP_URL="$${SSM_APP_URL:-$DEFAULT_ORIGIN}"
    CLIENT_URL="$${SSM_CLIENT_URL:-$DEFAULT_ORIGIN}"
    OAUTH_CALLBACK_BASE_URL="$${SSM_OAUTH_BASE:-$DEFAULT_ORIGIN}"
    GHCR_OWNER="$${SSM_GHCR_OWNER:-$DEFAULT_GHCR_OWNER}"
    IMAGE_TAG="$${CLI_IMAGE_TAG:-$${SSM_IMAGE_TAG:-latest}}"
    AWS_KMS_KEY_ID="$${SSM_KMS_KEY_ID:-$KMS_KEY_ARN}"

    DB_PASSWORD_ENCODED=$(jq -rn --arg v "$DB_PASSWORD" '$v | @uri')
    DATABASE_URL="postgresql://$${DB_USERNAME}:$${DB_PASSWORD_ENCODED}@$${RDS_ENDPOINT}/$${DB_NAME}"

    TMP_ENV=$(mktemp "$APP_DIR/.env.prod.XXXXXX")
    chmod 600 "$TMP_ENV"

    jq -rn \
      --argjson ssm "$SSM_MAP" \
      --arg ghcr_owner "$GHCR_OWNER" \
      --arg image_tag "$IMAGE_TAG" \
      --arg app_domain "$APP_DOMAIN" \
      --arg app_url "$APP_URL" \
      --arg client_url "$CLIENT_URL" \
      --arg oauth_base "$OAUTH_CALLBACK_BASE_URL" \
      --arg s3_bucket "$S3_BUCKET" \
      --arg aws_region "$AWS_REGION" \
      --arg cloudwatch_log_group "$CLOUDWATCH_LOG_GROUP" \
      --arg kms_key_id "$AWS_KMS_KEY_ID" \
      --arg db_url "$DATABASE_URL" '
      ({
        NODE_ENV: "production",
        PORT: "3001",
        ENABLE_DEMO_AUTH: "false",
        MOCK_AGENTS: "false",
        COOKIE_SAMESITE: "lax"
      }
      + ($ssm | del(.DB_PASSWORD))
      + {
        GHCR_OWNER: $ghcr_owner,
        IMAGE_TAG: $image_tag,
        APP_DOMAIN: $app_domain,
        APP_URL: $app_url,
        CLIENT_URL: $client_url,
        OAUTH_CALLBACK_BASE_URL: $oauth_base,
        S3_BUCKET: $s3_bucket,
        AWS_REGION: $aws_region,
        CLOUDWATCH_LOG_GROUP: $cloudwatch_log_group,
        AWS_KMS_KEY_ID: $kms_key_id,
        STORAGE_MODE: "s3",
        DATABASE_SSL: "true",
        DATABASE_SSL_CA: "/etc/ssl/certs/rds-global-bundle.pem",
        DATABASE_URL: $db_url
      })
      | to_entries
      | sort_by(.key)
      | .[]
      | "\(.key)=\(.value)"
    ' > "$TMP_ENV"

    chown ubuntu:ubuntu "$TMP_ENV"
    chmod 600 "$TMP_ENV"
    mv -f "$TMP_ENV" "$ENV_FILE"

    echo "[sync-and-up] Updated $ENV_FILE (APP_DOMAIN=$APP_DOMAIN, IMAGE_TAG=$IMAGE_TAG)."

    curl -fsSL "https://raw.githubusercontent.com/$RELEASE_REPO/$RELEASE_REF/docker-compose.release.yml" \
      -o "$COMPOSE_FILE"
    curl -fsSL "https://raw.githubusercontent.com/$RELEASE_REPO/$RELEASE_REF/docker-compose.aws.yml" \
      -o "$COMPOSE_AWS_FILE"
    chown ubuntu:ubuntu "$COMPOSE_FILE" "$COMPOSE_AWS_FILE"

    cd "$APP_DIR"
    echo "[sync-and-up] Pulling containers and starting Project V..."
    docker compose -f docker-compose.release.yml -f docker-compose.aws.yml --env-file .env.prod pull
    docker compose -f docker-compose.release.yml -f docker-compose.aws.yml --env-file .env.prod up -d --remove-orphans
    echo "[sync-and-up] Stack is up (IMAGE_TAG=$IMAGE_TAG)."
    SYNC_SCRIPT_EOF

    chmod 755 /opt/project-v/sync-and-up.sh
    chown -R ubuntu:ubuntu /opt/project-v

    /opt/project-v/sync-and-up.sh
  EOF

  tags = {
    Name        = "${var.project_name}-ec2"
    Project     = "project-v"
    Environment = "prod"
  }
}

resource "aws_eip" "app" {
  count = var.enable_elastic_ip ? 1 : 0

  domain   = "vpc"
  instance = aws_instance.app.id

  tags = {
    Name        = "${var.project_name}-eip"
    Project     = "project-v"
    Environment = "prod"
  }
}

locals {
  custom_domain = trimspace(var.custom_domain)
  public_ip     = var.enable_elastic_ip ? aws_eip.app[0].public_ip : aws_instance.app.public_ip
  app_domain    = local.custom_domain != "" ? local.custom_domain : "${replace(local.public_ip, ".", "-")}.sslip.io"
}
