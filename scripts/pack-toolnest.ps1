$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Push-Location $root
try {
    & "$root\fnpack.exe" build -d toolnest
    if ($LASTEXITCODE -ne 0) { throw 'fnpack build failed' }
    python scripts/fix-perms.py toolnest.fpk
    if ($LASTEXITCODE -ne 0) { throw 'FPK permission repair failed' }
    New-Item -ItemType Directory -Force dist | Out-Null
    $versionLine = Get-Content toolnest/manifest | Where-Object { $_ -match '^version\s*=' }
    $packageVersion = ($versionLine -split '=', 2)[1].Trim()
    $outputFile = "dist/toolnest-$packageVersion.fpk"
    Move-Item -LiteralPath toolnest.fpk -Destination $outputFile -Force
    Get-FileHash -LiteralPath $outputFile -Algorithm SHA256
} finally { Pop-Location }
