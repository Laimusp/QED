# QED mini-agent (T-314): the install for Windows. The board gives it once with this device's key (the line
# `powershell … irm '<url>' | iex` works once); it puts the agent into %LOCALAPPDATA%\QED Agent, starts it at every
# logon without a window (HKCU Run → wscript run.vbs → hidden PowerShell) and waits until it connects.
# Run again — the agent of an older install is stopped and replaced.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $QedUrl = '__QED_URL__'
  $QedKey = '__QED_KEY__'
  $Dir = if ($env:QED_AGENT_DIR) { $env:QED_AGENT_DIR } else { Join-Path $env:LOCALAPPDATA 'QED Agent' }
  $RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  $Ascii = New-Object System.Text.ASCIIEncoding
  $Utf8Bom = New-Object System.Text.UTF8Encoding $true
  function Say([string]$Text) { Write-Host ('QED: ' + $Text) }

  # the agent of an older install — by the full paths of its own files: its run.vbs first (it would start the agent
  # again), then the agent itself; the new one starts once they are gone
  if (-not $env:QED_AGENT_NO_AUTOSTART) {
    # as text, not a pattern: «[» and «]» in a user's folder are no wildcards
    $own = @((Join-Path $Dir 'run.vbs'), (Join-Path $Dir 'agent.ps1')) | ForEach-Object { '"' + $_ + '"' }
    $old = @(Get-CimInstance Win32_Process -Filter "Name='wscript.exe' OR Name='powershell.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $cl = [string]$_.CommandLine; $_.ProcessId -ne $PID -and ($own | Where-Object { $cl.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 }) } |
      Sort-Object { if ($_.Name -eq 'wscript.exe') { 0 } else { 1 } })
    # with its tree: a command the old agent runs goes too (nobody would watch its time or a revocation)
    foreach ($p in $old) { try { & cmd.exe /d /c "taskkill.exe /T /F /PID $($p.ProcessId) >nul 2>&1" } catch { } }
    foreach ($p in $old) { Wait-Process -Id $p.ProcessId -Timeout 5 -ErrorAction SilentlyContinue }
  }
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  Remove-Item -LiteralPath (Join-Path $Dir 'state') -Force -ErrorAction SilentlyContinue
  [IO.File]::WriteAllText((Join-Path $Dir 'url'), $QedUrl, $Ascii)
  [IO.File]::WriteAllText((Join-Path $Dir 'key'), $QedKey, $Ascii)
  $agent = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__QED_AGENT_B64__'))
  # Windows PowerShell 5.1 reads a script without the mark as the system code page: the Russian lines need the BOM
  [IO.File]::WriteAllText((Join-Path $Dir 'agent.ps1'), $agent, $Utf8Bom)
  $vbs = @(
    'Set sh = CreateObject("WScript.Shell")',
    'dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)',
    'Do',
    '  rc = sh.Run("powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & dir & "\agent.ps1""", 0, True)',
    '  If rc = 0 Then Exit Do',
    '  If rc <> 75 Then WScript.Sleep 10000',
    'Loop'
  ) -join "`r`n"
  [IO.File]::WriteAllText((Join-Path $Dir 'run.vbs'), $vbs, $Ascii)

  if ($env:QED_AGENT_NO_AUTOSTART) {
    Say "мини-агент записан в $Dir (без автозапуска)"
    return
  }
  $vbsPath = Join-Path $Dir 'run.vbs'
  Set-ItemProperty -Path $RunKey -Name 'QED Agent' -Value ('wscript.exe "' + $vbsPath + '"')
  Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $vbsPath + '"') -WindowStyle Hidden

  Say 'мини-агент установлен, подключаюсь к доске…'
  for ($i = 0; $i -lt 30; $i++) {
    if (Test-Path -LiteralPath (Join-Path $Dir 'state')) {
      Say 'мини-агент на связи — он будет запускаться сам при входе в Windows. Это окно можно закрыть.'
      return
    }
    Start-Sleep -Seconds 1
  }
  Say ('мини-агент установлен, но к доске пока не подключился — журнал: ' + (Join-Path $Dir 'agent.log'))
}
