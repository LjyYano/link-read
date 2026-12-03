$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$python = $env:LINKREAD_PYTHON
if (-not $python) {
    $python = Join-Path $repo '.venv\Scripts\python.exe'
}
if (-not (Test-Path -LiteralPath $python -PathType Leaf)) {
    throw 'Python was not found. Create the repository .venv or set LINKREAD_PYTHON to the full interpreter path.'
}
if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    throw 'Cargo was not found. Install the stable Rust MSVC toolchain.'
}
$npm = (Get-Command npm.cmd).Source
$previousPython = $env:LINKREAD_PYTHON
$env:LINKREAD_PYTHON = (Resolve-Path -LiteralPath $python).Path

Push-Location -LiteralPath $PSScriptRoot
try {
    if (-not (Test-Path -LiteralPath 'node_modules\.bin\tauri.cmd' -PathType Leaf)) {
        & $npm ci
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    & $npm run tauri -- dev
    exit $LASTEXITCODE
} finally {
    Pop-Location
    $env:LINKREAD_PYTHON = $previousPython
}
