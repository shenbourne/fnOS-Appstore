$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Push-Location $root
$wizardPath = Join-Path $root 'piclist\wizard\install'
$wizardTemplate = Get-Content -LiteralPath $wizardPath -Raw -Encoding UTF8
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
try {
    $versionLines = @(Get-Content -LiteralPath (Join-Path $root 'piclist\manifest') -Encoding UTF8 | Where-Object { $_ -match '^version\s*=' })
    if ($versionLines.Count -ne 1) { throw 'PicList manifest must contain exactly one version' }
    $packageVersion = ($versionLines[0] -split '=', 2)[1].Trim()
    if ($packageVersion -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { throw 'PicList manifest version is invalid' }
    $outputFile = Join-Path $root "dist\piclist-$packageVersion.fpk"
    if (Test-Path -LiteralPath $outputFile) { throw "Package already exists; refusing to overwrite: $outputFile" }
    $buildOutputFile = Join-Path $root 'piclist.fpk'
    if (Test-Path -LiteralPath $buildOutputFile) { throw "Build output already exists; refusing to overwrite: $buildOutputFile" }
    $panelScripts = @(Get-ChildItem -LiteralPath (Join-Path $root 'piclist\app\panel') -File | Where-Object { $_.Extension -in '.js', '.mjs' } | Sort-Object Name)
    foreach ($panelScript in $panelScripts) {
        node --check $panelScript.FullName
        if ($LASTEXITCODE -ne 0) { throw "Panel script syntax check failed: $($panelScript.Name)" }
    }
    $randomBytes = New-Object byte[] 24
    $randomGenerator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $randomGenerator.GetBytes($randomBytes)
    } finally {
        $randomGenerator.Dispose()
    }
    $randomKey = -join ($randomBytes | ForEach-Object { $_.ToString('x2') })
    if ($wizardTemplate -notmatch '__PICLIST_RANDOM_KEY__') {
        throw 'PicList wizard random-key placeholder is missing'
    }
    $wizardBuild = $wizardTemplate.Replace('__PICLIST_RANDOM_KEY__', $randomKey)
    [System.IO.File]::WriteAllText($wizardPath, $wizardBuild, $utf8NoBom)
    & "$root\fnpack.exe" build -d piclist
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath 'piclist.fpk')) { throw 'fnpack build failed' }
    python scripts/fix-perms.py piclist.fpk
    if ($LASTEXITCODE -ne 0) { throw 'FPK permission repair failed' }
    New-Item -ItemType Directory -Force dist | Out-Null
    if (Test-Path -LiteralPath $outputFile) { throw "Package already exists; refusing to overwrite: $outputFile" }
    Move-Item -LiteralPath piclist.fpk -Destination $outputFile
    Get-FileHash -LiteralPath $outputFile -Algorithm SHA256
} finally {
    [System.IO.File]::WriteAllText($wizardPath, $wizardTemplate, $utf8NoBom)
    Pop-Location
}
