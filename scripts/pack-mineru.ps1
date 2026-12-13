$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Push-Location $root
try {
    & "$root\fnpack.exe" build -d mineru
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath 'mineru.fpk')) { throw 'fnpack build failed' }
    python scripts/fix-perms.py mineru.fpk
    if ($LASTEXITCODE -ne 0) { throw 'FPK permission repair failed' }
    New-Item -ItemType Directory -Force dist | Out-Null
    Move-Item -LiteralPath mineru.fpk -Destination dist/mineru-1.0.0.fpk -Force
    Get-FileHash -LiteralPath dist/mineru-1.0.0.fpk -Algorithm SHA256
} finally { Pop-Location }
