<#
.SYNOPSIS
  Seeds Project V production secrets into AWS SSM Parameter Store as SecureString parameters.

.DESCRIPTION
  Reads KEY=VALUE pairs from a gitignored local .env.ssm file (if present), or interactively
  prompts for required production secrets (DB_PASSWORD, JWT_SECRET, LOCAL_KMS_KEY) and optional
  OAuth / AI provider keys, then writes each non-empty parameter under /<Prefix>/<KEY> as
  SecureString in the target AWS region (default: ap-southeast-1).

.EXAMPLE
  .\infra\scripts\seed-ssm.ps1

.EXAMPLE
  .\infra\scripts\seed-ssm.ps1 -EnvFile .\infra\.env.ssm -Region ap-southeast-1 -Prefix /project-v/prod
#>
[CmdletBinding()]
param(
    [string]$EnvFile = "",
    [string]$Region = "ap-southeast-1",
    [string]$Prefix = "/project-v/prod",
    [switch]$Interactive,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Read-SecretPrompt {
    param(
        [Parameter(Mandatory = $true)][string]$PromptText,
        [switch]$Optional
    )
    $secure = Read-Host -Prompt $PromptText -AsSecureString
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        $plain = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
    }
    finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
    if (-not $Optional -and [string]::IsNullOrWhiteSpace($plain)) {
        return ""
    }
    return $plain.Trim()
}

function New-RandomHex64 {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
    }
    finally {
        $rng.Dispose()
    }
    return ([System.BitConverter]::ToString($bytes) -replace "-", "").ToLowerInvariant()
}

# Verify AWS CLI is available unless DryRun
if (-not $DryRun) {
    if (-not (Get-Command aws -ErrorAction SilentlyContinue)) {
        throw "AWS CLI ('aws') not found on PATH. Install AWS CLI v2 and configure credentials first."
    }
}

# Normalize prefix to /foo/bar (leading slash, no trailing slash)
$NormalizedPrefix = "/" + $Prefix.Trim().Trim("/")
if ($NormalizedPrefix -eq "/") {
    throw "Prefix must not be empty."
}

# Resolve default .env.ssm path if not explicitly supplied
if ([string]::IsNullOrWhiteSpace($EnvFile) -and -not $Interactive) {
    $candidates = @(
        (Join-Path $PSScriptRoot "..\.env.ssm"),
        (Join-Path (Get-Location).Path ".env.ssm")
    )
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) {
            $EnvFile = (Resolve-Path -LiteralPath $candidate).Path
            break
        }
    }
}

$params = [ordered]@{}

if (-not $Interactive -and -not [string]::IsNullOrWhiteSpace($EnvFile)) {
    if (-not (Test-Path -LiteralPath $EnvFile)) {
        throw "Specified EnvFile does not exist: $EnvFile"
    }
    Write-Host "Reading secrets from $EnvFile ..."
    $lines = Get-Content -LiteralPath $EnvFile -Encoding UTF8
    foreach ($rawLine in $lines) {
        $line = $rawLine.Trim()
        if ([string]::IsNullOrWhiteSpace($line) -or $line.StartsWith("#")) {
            continue
        }
        $eqIndex = $line.IndexOf("=")
        if ($eqIndex -lt 1) {
            Write-Warning "Skipping malformed line (no '='): $line"
            continue
        }
        $key = $line.Substring(0, $eqIndex).Trim()
        $val = $line.Substring($eqIndex + 1).Trim()

        # Strip optional matching single or double quotes
        if (($val.StartsWith('"') -and $val.EndsWith('"') -and $val.Length -ge 2) -or
            ($val.StartsWith("'") -and $val.EndsWith("'") -and $val.Length -ge 2)) {
            $val = $val.Substring(1, $val.Length - 2)
        }

        if ($key -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') {
            throw "Invalid parameter key name in ${EnvFile}: '$key'"
        }

        if (-not [string]::IsNullOrEmpty($val)) {
            $params[$key] = $val
        }
    }
}
else {
    Write-Host "Interactive mode: enter production secrets for SSM prefix '$NormalizedPrefix' ($Region)."
    Write-Host "Leave optional fields blank to skip them."
    Write-Host ""

    $dbPass = Read-SecretPrompt -PromptText "DB_PASSWORD (required, >= 16 chars, must match RDS db_password)"
    if ($dbPass.Length -lt 16) {
        throw "DB_PASSWORD must be at least 16 characters long."
    }
    $params["DB_PASSWORD"] = $dbPass

    $jwtSecret = Read-SecretPrompt -PromptText "JWT_SECRET (press Enter to auto-generate 64-char hex)" -Optional
    if ([string]::IsNullOrWhiteSpace($jwtSecret)) {
        $jwtSecret = New-RandomHex64
        Write-Host "  Generated random 64-char hex JWT_SECRET."
    }
    $params["JWT_SECRET"] = $jwtSecret

    $kmsKey = Read-SecretPrompt -PromptText "LOCAL_KMS_KEY (64-char hex; press Enter to auto-generate)" -Optional
    if ([string]::IsNullOrWhiteSpace($kmsKey)) {
        $kmsKey = New-RandomHex64
        Write-Host "  Generated random 64-char hex LOCAL_KMS_KEY."
    }
    $params["LOCAL_KMS_KEY"] = $kmsKey

    $optionalKeys = @(
        "GOOGLE_CLIENT_ID",
        "GOOGLE_CLIENT_SECRET",
        "GITHUB_CLIENT_ID",
        "GITHUB_CLIENT_SECRET",
        "GEMINI_API_KEY",
        "GROQ_API_KEY",
        "OPENROUTER_API_KEY"
    )
    foreach ($optKey in $optionalKeys) {
        $optVal = Read-SecretPrompt -PromptText "$optKey (optional, Enter to skip)" -Optional
        if (-not [string]::IsNullOrWhiteSpace($optVal)) {
            $params[$optKey] = $optVal
        }
    }
}

# Validate required secrets
$requiredKeys = @("DB_PASSWORD", "JWT_SECRET")
foreach ($req in $requiredKeys) {
    if (-not $params.Contains($req) -or [string]::IsNullOrWhiteSpace($params[$req])) {
        throw "Required secret '$req' is missing or empty."
    }
}

if ($params["DB_PASSWORD"].Length -lt 16) {
    throw "DB_PASSWORD must be at least 16 characters long (required by infra/variables.tf)."
}

$hasAwsKms = $params.Contains("AWS_KMS_KEY_ID") -and -not [string]::IsNullOrWhiteSpace($params["AWS_KMS_KEY_ID"])
if (-not $hasAwsKms) {
    if (-not $params.Contains("LOCAL_KMS_KEY") -or [string]::IsNullOrWhiteSpace($params["LOCAL_KMS_KEY"])) {
        throw "Either LOCAL_KMS_KEY (64-char hex) or AWS_KMS_KEY_ID must be provided."
    }
    if ($params["LOCAL_KMS_KEY"] -notmatch '^[0-9a-fA-F]{64}$') {
        throw "LOCAL_KMS_KEY must be a 64-character hex string (32 bytes)."
    }
}

Write-Host ""
Write-Host "Pushing $($params.Count) SecureString parameter(s) to $NormalizedPrefix/* in $Region ..."

foreach ($key in $params.Keys) {
    $paramName = "$NormalizedPrefix/$key"
    if ($DryRun) {
        Write-Host "  [DRY-RUN] aws ssm put-parameter --region $Region --name $paramName --type SecureString --overwrite"
        continue
    }

    & aws ssm put-parameter `
        --region $Region `
        --name $paramName `
        --value $params[$key] `
        --type SecureString `
        --overwrite `
        --no-cli-pager | Out-Null

    if ($LASTEXITCODE -ne 0) {
        throw "Failed to put SSM parameter: $paramName (exit code $LASTEXITCODE)"
    }
    Write-Host "  [OK] $paramName (SecureString)"
}

Write-Host ""
Write-Host "Done. Next step: run 'terraform apply' in infra/, or trigger /opt/project-v/sync-and-up.sh on EC2."
