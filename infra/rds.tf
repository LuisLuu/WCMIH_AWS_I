resource "aws_db_subnet_group" "rds" {
  name       = "${var.project_name}-rds-subnet-group"
  subnet_ids = data.aws_subnets.default.ids

  tags = {
    Name = "${var.project_name}-rds-subnet-group"
  }
}

resource "aws_db_instance" "postgres" {
  identifier                 = var.db_identifier
  engine                     = "postgres"
  engine_version             = var.db_engine_version
  instance_class             = var.db_instance_class
  allocated_storage          = var.db_allocated_storage
  storage_type               = "gp3"
  storage_encrypted          = true
  db_name                    = var.db_name
  username                   = var.db_username
  password                   = var.db_password
  db_subnet_group_name       = aws_db_subnet_group.rds.name
  vpc_security_group_ids     = [aws_security_group.rds.id]
  publicly_accessible        = false
  backup_retention_period    = var.production_mode ? 7 : 0
  deletion_protection        = var.production_mode
  skip_final_snapshot        = !var.production_mode
  final_snapshot_identifier  = var.production_mode ? "${var.db_identifier}-final-snapshot" : null
  auto_minor_version_upgrade = true
  apply_immediately          = true

  tags = {
    Name = var.db_identifier
  }
}
