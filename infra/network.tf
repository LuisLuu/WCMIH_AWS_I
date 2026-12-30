data "aws_vpc" "default" {
  default = true
}

data "aws_subnets" "default" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }
}

resource "aws_security_group" "ec2" {
  name        = "project-v-ec2-sg"
  description = "Project V EC2 security group (HTTP/HTTPS public, SSH closed by default unless ssh_allowed_cidr is set)"
  vpc_id      = data.aws_vpc.default.id

  tags = {
    Name = "project-v-ec2-sg"
  }
}

resource "aws_vpc_security_group_ingress_rule" "ec2_http_ipv4" {
  security_group_id = aws_security_group.ec2.id
  description       = "Allow HTTP for Caddy ACME challenge and HTTPS redirect"
  from_port         = 80
  to_port           = 80
  ip_protocol       = "tcp"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "ec2_https_tcp_ipv4" {
  security_group_id = aws_security_group.ec2.id
  description       = "Allow HTTPS (TCP) to Caddy reverse proxy"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "ec2_https_udp_ipv4" {
  security_group_id = aws_security_group.ec2.id
  description       = "Allow HTTP/3 QUIC (UDP 443) to Caddy reverse proxy"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "udp"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "ec2_ssh" {
  count = trimspace(var.ssh_allowed_cidr) != "" ? 1 : 0

  security_group_id = aws_security_group.ec2.id
  description       = "Allow SSH only from operator CIDR"
  from_port         = 22
  to_port           = 22
  ip_protocol       = "tcp"
  cidr_ipv4         = trimspace(var.ssh_allowed_cidr)
}

resource "aws_vpc_security_group_egress_rule" "ec2_all_egress" {
  security_group_id = aws_security_group.ec2.id
  description       = "Allow outbound traffic for GHCR pulls, AWS APIs, LLM APIs, and RDS"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_security_group" "rds" {
  name        = "project-v-rds-sg"
  description = "Project V RDS security group (PostgreSQL 5432 allowed ONLY from project-v-ec2-sg)"
  vpc_id      = data.aws_vpc.default.id

  tags = {
    Name = "project-v-rds-sg"
  }
}

resource "aws_vpc_security_group_ingress_rule" "rds_postgres_from_ec2" {
  security_group_id            = aws_security_group.rds.id
  description                  = "Allow PostgreSQL exclusively from Project V EC2 security group"
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
  referenced_security_group_id = aws_security_group.ec2.id
}
