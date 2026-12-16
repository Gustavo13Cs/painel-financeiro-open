$ErrorActionPreference = 'Stop'
$taskRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$taskScript = Join-Path $taskRoot 'scripts\backup-local.ts'
if (!(Test-Path -LiteralPath $taskScript -PathType Leaf)) { throw 'Backup script not found.' }
$taskNode = (Get-Command node.exe -ErrorAction Stop).Source
$taskIdentity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$taskLogDir = Join-Path $env:LOCALAPPDATA 'painel-financeiro-open-backups\automaticos'
New-Item -ItemType Directory -Path $taskLogDir -Force | Out-Null
function Quote-TaskLiteral([string]$value) { return "'" + $value.Replace("'", "''") + "'" }
$taskCode = '& ' + (Quote-TaskLiteral $taskNode) + ' ' + (Quote-TaskLiteral $taskScript) + ' *> ' + (Quote-TaskLiteral (Join-Path $taskLogDir 'scheduled-last.log')) + '; exit $LASTEXITCODE'
$taskEncoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($taskCode))
$taskAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -WindowStyle Hidden -EncodedCommand ' + $taskEncoded) -WorkingDirectory $taskRoot
$taskTrigger = New-ScheduledTaskTrigger -Daily -At '20:00'
$taskSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 20) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 15)
$taskPrincipal = New-ScheduledTaskPrincipal -UserId $taskIdentity.User.Value -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'PainelFinanceiroOpen-BackupDiario' -Action $taskAction -Trigger $taskTrigger -Settings $taskSettings -Principal $taskPrincipal -Description 'Encrypted daily local backup; requires Docker and logged-in user.' -Force | Out-Null
Write-Output 'BACKUP_TASK_INSTALLED: daily 20:00, start when available, retain 14 encrypted copies.'
