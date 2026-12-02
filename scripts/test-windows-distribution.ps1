param([Parameter(Mandatory)][string]$Packages)
$ErrorActionPreference = 'Stop'

# This test installs into HKCU. Only run in the dedicated, disposable CI account.
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($identity.Name -ne "$env:COMPUTERNAME\ApiHubReleaseQA" -or
    $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'A disposable standard ApiHubReleaseQA account is required.'
}
Write-Host "Testing Windows distribution as $($identity.Name)"

# The alternate-account process can inherit path variables from the runner.
# Resolve known folders from the current Windows profile before running Setup.
$env:USERPROFILE = [Environment]::GetFolderPath('UserProfile')
$env:APPDATA = [Environment]::GetFolderPath('ApplicationData', 'Create')
$env:LOCALAPPDATA = [Environment]::GetFolderPath('LocalApplicationData', 'Create')
if (!$env:USERPROFILE -or !$env:APPDATA -or !$env:LOCALAPPDATA) {
  throw 'The standard user profile is unavailable.'
}
$env:TEMP = [IO.Directory]::CreateDirectory((Join-Path $env:LOCALAPPDATA 'Temp')).FullName
$env:TMP = $env:TEMP

Remove-Item Env:ELECTRON_DISABLE_SANDBOX, Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
$setup = @(Get-ChildItem -LiteralPath $Packages -Filter '* Setup *.exe')
$portable = @(Get-ChildItem -LiteralPath $Packages -Filter '*-portable.exe')
if ($setup.Count -ne 1 -or $portable.Count -ne 1) { throw 'Expected one installer and one portable executable.' }

function Invoke-Setup([string[]]$Arguments, [int]$ExpectedExitCode) {
  $process = Start-Process -FilePath $setup[0].FullName -ArgumentList $Arguments -WindowStyle Hidden -PassThru
  if (!$process.WaitForExit(180000)) {
    $process.Kill($true)
    throw 'Installer timed out.'
  }
  if ($process.ExitCode -ne $ExpectedExitCode) { throw "Installer returned $($process.ExitCode), expected $ExpectedExitCode." }
}

function Test-Window([string]$Executable, [switch]$PortableLauncher) {
  $launcher = Start-Process -FilePath $Executable -PassThru
  try {
    $deadline = [DateTime]::UtcNow.AddMinutes(2)
    while ([DateTime]::UtcNow -lt $deadline -and !$launcher.HasExited) {
      $mainId = $launcher.Id
      if ($PortableLauncher) {
        $mainId = (Get-CimInstance Win32_Process -Filter "ParentProcessId=$($launcher.Id) AND Name='API Hub Management Tools.exe'").ProcessId
      }
      if ($mainId) {
        $main = Get-Process -Id $mainId -ErrorAction SilentlyContinue
        if ($main.MainWindowTitle -eq 'API Hub Management Tools' -and $main.Responding) {
          $children = Get-CimInstance Win32_Process -Filter "ParentProcessId=$mainId"
          if ($children.CommandLine -match '--type=renderer') {
            Write-Host "Window and renderer ready for $Executable"
            return
          }
        }
      }
      Start-Sleep -Milliseconds 500
    }
    throw "Application window or renderer failed to start for $Executable"
  } finally {
    if (!$launcher.HasExited) { $launcher.Kill($true); $launcher.WaitForExit() }
  }
}

$lowDirectory = New-Item -ItemType Directory -Path (Join-Path $env:TEMP 'LowInstallTarget')
icacls $lowDirectory.FullName /setintegritylevel '(OI)(CI)L'
if ($LASTEXITCODE -ne 0) { throw 'Could not prepare Low integrity test directory.' }
Invoke-Setup @('/S', '/currentuser', "/D=$($lowDirectory.FullName)") 5
if (Get-ChildItem -LiteralPath $lowDirectory.FullName -Force) { throw 'Rejected installation left files behind.' }
Write-Host 'Installer rejected the Low integrity target.'
Invoke-Setup @('/S', '/currentuser') 0
Write-Host 'Per-user installation completed.'
$installed = @(Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'Programs') -Recurse -Filter 'API Hub Management Tools.exe')
if ($installed.Count -ne 1) { throw 'Expected one installed application in the standard user profile.' }
Test-Window $installed[0].FullName
Test-Window $portable[0].FullName -PortableLauncher
