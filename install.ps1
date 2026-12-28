# Compatible with Windows PowerShell 5.1 and PowerShell 7.
$ErrorActionPreference = 'Stop'
$installer = Join-Path $PSScriptRoot 'scripts/install-shiloh.mjs'
& node $installer @args
exit $LASTEXITCODE
