# QED mini-agent (T-314) for Windows: takes files and commands from the QED board of the person's PC.
# Put here by the board's install line (install.ps1), started at logon by run.vbs (HKCU Run «QED Agent»), updated by
# the board itself. Nothing but Windows PowerShell 5.1 and .NET of Windows.
# The way: GET <url>/api/agent/poll waits for a job up to 25 s; a job is lines of text (SPEC «Мини-агент»).
$QED_AGENT_VERSION = 2

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Dir = if ($env:QED_AGENT_DIR) { $env:QED_AGENT_DIR } else { Join-Path $env:LOCALAPPDATA 'QED Agent' }
$OsName = if ($env:QED_AGENT_OS) { $env:QED_AGENT_OS } else { 'windows' }
$LogFile = Join-Path $Dir 'agent.log'
$Tmp = Join-Path $Dir 'tmp'
$KeyFile = Join-Path $Dir 'key'
$OutputMax = 262144
# the output of a command on the disk at most while it runs: more — it is stopped (the disk is the person's)
$OutputDiskMax = 64MB
# a command tells the board «still on» this often; the board says when the job ended there (its time, the device revoked)
$Beat = if ($env:QED_AGENT_BEAT -match '^\d+$') { [int]$env:QED_AGENT_BEAT } else { 10 }
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$Utf8 = New-Object System.Text.UTF8Encoding $false
$Utf8Bom = New-Object System.Text.UTF8Encoding $true

# the listener of the board takes TLS 1.3 only
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]12288 -bor [Net.SecurityProtocolType]3072 } catch { }
# tests: the listener's own test certificate (its SHA-1), trusted besides the system's
if ($env:QED_AGENT_PIN) {
  $pin = $env:QED_AGENT_PIN.ToUpperInvariant()
  [Net.ServicePointManager]::ServerCertificateValidationCallback = { param($s, $c, $ch, $e) ($e -eq 'None') -or ($c.GetCertHashString() -eq $pin) }.GetNewClosure()
}

function Write-Log([string]$Text) {
  try { [IO.File]::AppendAllText($LogFile, ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $Text + "`r`n"), $Utf8) } catch { }
}

if (-not (Test-Path -LiteralPath $KeyFile) -or -not (Test-Path -LiteralPath (Join-Path $Dir 'url'))) { exit 0 }
$Url = ([IO.File]::ReadAllText((Join-Path $Dir 'url'))).Trim()
$Key = ([IO.File]::ReadAllText($KeyFile)).Trim()
# tests: connect straight to the local IP with Host kept as the board's domain (no network DNS, no proxy)
$ConnectUrl = $Url
$HostHeader = $null
if ($env:QED_AGENT_CONNECT) {
  $u = [Uri]$Url
  $ConnectUrl = $u.Scheme + '://' + $env:QED_AGENT_CONNECT + ':' + $u.Port
  $HostHeader = $u.Host
}
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null
if ((Test-Path -LiteralPath $LogFile) -and (Get-Item -LiteralPath $LogFile).Length -gt 1MB) { Remove-Item -LiteralPath $LogFile -Force }

# one agent per folder: a second start (the install again, a second logon) leaves the first one alone
$sha = New-Object System.Security.Cryptography.SHA1Managed
$mutexName = 'Local\QED-Agent-' + ([BitConverter]::ToString($sha.ComputeHash($Utf8.GetBytes($Dir.ToLowerInvariant())))).Replace('-', '')
$mutex = New-Object System.Threading.Mutex($false, $mutexName)
# a moment for the agent of an older install the install has just stopped
try { if (-not $mutex.WaitOne(5000)) { exit 0 } } catch [System.Threading.AbandonedMutexException] { }

function B64([string]$s) { [Convert]::ToBase64String($Utf8.GetBytes($s)) }
function UnB64([string]$s) { if (-not $s) { return '' }; $Utf8.GetString([Convert]::FromBase64String($s)) }

$HostName = $env:COMPUTERNAME
$HostQ = (B64 $HostName).Replace('+', '-').Replace('/', '_').TrimEnd('=')

function Err-Text($Ex) {
  $msg = [string]$Ex.Message
  $inner = $Ex.InnerException
  while ($inner -and $inner.InnerException) { $inner = $inner.InnerException }
  if ($inner -and $inner.Message -and $msg.IndexOf($inner.Message, [StringComparison]::Ordinal) -lt 0) { return ($msg + ' — ' + $inner.Message) }
  return $msg
}

# one request to the board: @{ Code; Text } — the body as text, or into OutFile when 200
function Invoke-Qed([string]$Method, [string]$Path, [byte[]]$Body = $null, [string]$OutFile = $null, [int]$TimeoutMs = 60000) {
  $req = [Net.HttpWebRequest]::Create($ConnectUrl + $Path)
  if ($HostHeader) {
    $req.Host = $HostHeader
    $req.Proxy = $null
  }
  $req.Method = $Method
  $req.Headers['Authorization'] = 'Bearer ' + $Key
  $req.Timeout = $TimeoutMs
  $req.ReadWriteTimeout = $TimeoutMs
  $req.AllowAutoRedirect = $false
  $req.KeepAlive = $true
  if ($null -ne $Body) {
    $req.ContentType = 'text/plain; charset=utf-8'
    $req.ContentLength = $Body.Length
    $s = $req.GetRequestStream()
    try { $s.Write($Body, 0, $Body.Length) } finally { $s.Close() }
  }
  try { $res = $req.GetResponse() } catch [Net.WebException] { $res = $_.Exception.Response; if ($null -eq $res) { throw } }
  try {
    $code = [int]$res.StatusCode
    $st = $res.GetResponseStream()
    if ($OutFile -and $code -eq 200) {
      $fs = [IO.File]::Create($OutFile)
      try { $st.CopyTo($fs) } finally { $fs.Close() }
      return @{ Code = $code; Text = '' }
    }
    $sr = New-Object IO.StreamReader($st, $Utf8)
    return @{ Code = $code; Text = $sr.ReadToEnd() }
  } finally { $res.Close() }
}

# a window on the screen: «Да» → $true; no, no answer in 60 s → $false, the reason in $script:AskWhy
$script:AskWhy = ''
function Ask([string]$Text) {
  $r = $null
  if ($env:QED_AGENT_ASK) { $r = $env:QED_AGENT_ASK }
  else {
    try { $r = (New-Object -ComObject WScript.Shell).Popup($Text, 60, 'QED', 4 + 48 + 4096) } catch { $r = 'error' }
  }
  if ($r -eq 6 -or $r -eq 'yes') { return $true }
  if ($r -eq -1 -or $r -eq 'timeout') { $script:AskWhy = 'на устройстве никто не ответил за 60 с' }
  elseif ($r -eq 'error') { $script:AskWhy = 'окно подтверждения на устройстве не открылось' }
  else { $script:AskWhy = 'отклонено на устройстве' }
  return $false
}

function Get-BaseDir([string]$Base) {
  if ($env:QED_AGENT_HOME) {
    switch ($Base) { 'desktop' { return Join-Path $env:QED_AGENT_HOME 'Desktop' } 'downloads' { return Join-Path $env:QED_AGENT_HOME 'Downloads' } 'documents' { return Join-Path $env:QED_AGENT_HOME 'Documents' } default { return $env:QED_AGENT_HOME } }
  }
  switch ($Base) {
    'desktop' { return [Environment]::GetFolderPath('Desktop') }
    'documents' { return [Environment]::GetFolderPath('MyDocuments') }
    'downloads' {
      try {
        $p = (Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders' -ErrorAction Stop).'{374DE290-123F-4565-9164-39C4925E467B}'
        if ($p) { return [Environment]::ExpandEnvironmentVariables($p) }
      } catch { }
      return Join-Path $env:USERPROFILE 'Downloads'
    }
    default { return $env:USERPROFILE }
  }
}

# «name (2).ext» next to a file that is there already
function Get-Unique([string]$Path) {
  $d = [IO.Path]::GetDirectoryName($Path); $stem = [IO.Path]::GetFileNameWithoutExtension($Path); $ext = [IO.Path]::GetExtension($Path)
  if (-not $stem) { $stem = $ext; $ext = '' }
  $i = 2
  while (Test-Path -LiteralPath (Join-Path $d ("$stem ($i)$ext"))) { $i++ }
  return Join-Path $d ("$stem ($i)$ext")
}

function Send-Result($Job, [System.Collections.Generic.List[string]]$Lines, [string]$Output, [bool]$HasOutput) {
  $text = "qed-result 1`n" + (($Lines | ForEach-Object { $_ + "`n" }) -join '')
  if ($HasOutput) { $text += "output`n" + $Output }
  $bytes = $Utf8.GetBytes($text)
  for ($try = 0; $try -lt 3; $try++) {
    try {
      $r = Invoke-Qed 'POST' ('/api/agent/jobs/' + $Job.Id + '/result') -Body $bytes -TimeoutMs 120000
      if ($r.Code -lt 300 -or $r.Code -eq 404 -or $r.Code -eq 401) { return }
      # too big for the board: it learns why at least
      if ($r.Code -eq 413) { $bytes = $Utf8.GetBytes("qed-result 1`nerror " + (B64 'ответ устройства больше, чем принимает доска') + "`n"); continue }
      Write-Log ('ответ на задание ' + $Job.Id + ' не принят (код ' + $r.Code + ')')
      if ($r.Code -ge 400 -and $r.Code -lt 500 -and $r.Code -ne 408 -and $r.Code -ne 429) { return }
    } catch { Write-Log ('ответ не отправлен: ' + $_.Exception.Message) }
    Start-Sleep -Seconds 3
  }
}

# Only the board's positive acknowledgement authorizes a job, including after a dialog or transfer.
function Test-StillOn($Job, [int]$TimeoutMs = 15000) {
  try {
    $a = Invoke-Qed 'POST' ('/api/agent/jobs/' + $Job.Id + '/alive') -Body ([byte[]]@()) -TimeoutMs $TimeoutMs
    return ($a.Code -eq 204)
  } catch { return $false }
}

# the size of a file being written now (by its handle: the folder's entry lags behind); none — 0
function Get-FileSize([string]$Path) {
  try { $fs = [IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite'); try { return $fs.Length } finally { $fs.Close() } } catch { return 0 }
}

function Invoke-Put($Job, $Lines) {
  # one window: what QED asked to confirm, and the files it would replace (only they are replaced)
  $ask = $Job.Confirm
  $existing = @()
  if ($Job.Replace -eq '1') {
    $existing = @($Job.Files | Where-Object { Test-Path -LiteralPath (Join-Path $Job.Target ($_.Rel.Replace('/', '\'))) } | ForEach-Object { $_.Rel })
    if ($existing.Count -gt 0) {
      $more = if ($existing.Count -gt 10) { "`n…и ещё $($existing.Count - 10)" } else { '' }
      $msg = "QED заменит на этом компьютере файлы ($($existing.Count)) в «$($Job.Target)»:`n" + (($existing | Select-Object -First 10) -join "`n") + $more
      $ask = if ($ask) { $ask + "`n`n" + $msg } else { $msg }
    }
  }
  if ($ask) {
    if (-not (Ask ($ask + "`n`nРазрешить?"))) { $Lines.Add('refused ' + (B64 $script:AskWhy)); return }
  }
  if (-not (Test-StillOn $Job)) { $Lines.Add('error ' + (B64 'ПК не подтвердил задание — файлы не записаны')); return }
  try { New-Item -ItemType Directory -Force -Path $Job.Target | Out-Null } catch { $Lines.Add('error ' + (B64 ('папка не создаётся: ' + $Job.Target + ' — ' + $_.Exception.Message))); return }
  foreach ($f in $Job.Files) {
    $want = Join-Path $Job.Target ($f.Rel.Replace('/', '\'))
    $dest = $want
    # its own name while it comes: a file of the person never gets cut
    $part = Join-Path ([IO.Path]::GetDirectoryName($want)) ('.qed-' + $Job.Id + '-' + $f.N + '.qedpart')
    try {
      New-Item -ItemType Directory -Force -Path ([IO.Path]::GetDirectoryName($want)) | Out-Null
      if ($Job.Replace -eq '1' -and (Test-Path -LiteralPath $want -PathType Container)) { $Lines.Add('placed ' + $f.N + ' err ' + (B64 ('на месте файла папка: ' + $want))); continue }
      # no limit on the whole file (a big one at a slow link takes long), only on a stall: 120 s for each read
      $r = Invoke-Qed 'GET' ('/api/agent/jobs/' + $Job.Id + '/files/' + $f.N) -OutFile $part -TimeoutMs 120000
      $got = if (Test-Path -LiteralPath $part) { (Get-Item -LiteralPath $part -Force).Length } else { 0 }
      if ($r.Code -ne 200 -or $got -ne [long]$f.Size) {
        Remove-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue
        # the device revoked or the job over at the board: the rest is not asked for
        if ($r.Code -eq 401 -or $r.Code -eq 404 -or $r.Code -eq 410) { Write-Log ('передача файлов прервана: задание снято на ПК (код ' + $r.Code + ')'); return }
        $Lines.Add('placed ' + $f.N + ' err ' + (B64 ("не скачан (код $($r.Code), байт $got из $($f.Size))")))
        continue
      }
      if (-not (Test-StillOn $Job)) {
        Remove-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue
        $Lines.Add('error ' + (B64 'ПК не подтвердил задание — передача остановлена'))
        return
      }
      if ($existing -contains $f.Rel) {
        # a file the window named — replaced; a folder that took its place meanwhile is not (Replace refuses one)
        if (Test-Path -LiteralPath $dest -PathType Container) { throw ('на месте файла папка: ' + $want) }
        if (Test-Path -LiteralPath $dest) { [IO.File]::Replace($part, $dest, [NullString]::Value) } else { [IO.File]::Move($part, $dest) }
      } else {
        # never over what is there (it may have come meanwhile): the next free «name (2).ext»
        $placed = $false
        for ($i = 0; $i -lt 20 -and -not $placed; $i++) {
          if (Test-Path -LiteralPath $dest) { $dest = Get-Unique $want }
          try { [IO.File]::Move($part, $dest); $placed = $true } catch [IO.IOException] { if (-not (Test-Path -LiteralPath $dest)) { throw } }
        }
        if (-not $placed) { throw ('не перенесён: ' + $dest) }
      }
      $Lines.Add('placed ' + $f.N + ' ok ' + (B64 $dest))
    } catch {
      Remove-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue
      $Lines.Add('placed ' + $f.N + ' err ' + (B64 $_.Exception.Message))
    }
  }
}

# the last $Max bytes of a file as UTF-8 text, from a whole character on: @{ Text; Cut }
function Read-Tail([string]$Path, [long]$Max) {
  if (-not (Test-Path -LiteralPath $Path)) { return @{ Text = ''; Cut = $false } }
  $fs = [IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
  try {
    $len = $fs.Length
    $take = [int][Math]::Min($len, $Max)
    [void]$fs.Seek($len - $take, 'Begin')
    $buf = New-Object byte[] $take
    $got = 0
    while ($got -lt $take) { $n = $fs.Read($buf, $got, $take - $got); if ($n -le 0) { break }; $got += $n }
    $start = 0
    if ($len -gt $Max) { while ($start -lt $got -and ($buf[$start] -band 0xC0) -eq 0x80) { $start++ } }
    return @{ Text = $Utf8.GetString($buf, $start, $got - $start); Cut = ($len -gt $Max) }
  } finally { $fs.Close() }
}

function Invoke-Run($Job, $Lines) {
  if ($Job.Confirm) {
    if (-not (Ask $Job.Confirm)) { $Lines.Add('refused ' + (B64 $script:AskWhy)); return $null }
  }
  if (-not (Test-StillOn $Job)) { $Lines.Add('error ' + (B64 'ПК не подтвердил задание — команда не запущена')); return $null }
  if (-not (Test-Path -LiteralPath $Job.Target -PathType Container)) { $Lines.Add('error ' + (B64 ('папки нет: ' + $Job.Target))); return $null }
  $script = Join-Path $Tmp ('run-' + $Job.Id + '.ps1')
  $outFile = Join-Path $Tmp ('run-' + $Job.Id + '.out')
  $errFile = Join-Path $Tmp ('run-' + $Job.Id + '.err')
  try {
  # the output goes to files, wide (tables are not cut at 120): nothing of the agent waits on a pipe that a program the
  # command left running holds open
  $body = "`$ProgressPreference = 'SilentlyContinue'`r`n[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding `$false`r`ntry { `$s = `$Host.UI.RawUI.BufferSize; `$Host.UI.RawUI.BufferSize = New-Object Management.Automation.Host.Size(4096, `$s.Height) } catch { }`r`n`$global:LASTEXITCODE = 0`r`ntry {`r`n& {`r`n" + $Job.Cmd + "`r`n}`r`n} catch { [Console]::Error.WriteLine((`$_ | Out-String)); exit 1 }`r`nif (`$global:LASTEXITCODE) { exit `$global:LASTEXITCODE }`r`nexit 0`r`n"
  [IO.File]::WriteAllText($script, $body, $Utf8Bom)
  $argLine = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $script + '"'
  $p = Start-Process -FilePath 'powershell.exe' -ArgumentList $argLine -WorkingDirectory $Job.Target -NoNewWindow -PassThru -RedirectStandardOutput $outFile -RedirectStandardError $errFile
  $null = $p.Handle
  $until = [DateTime]::UtcNow.AddSeconds([int]$Job.Timeout)
  $beatAt = [DateTime]::UtcNow.AddSeconds($Beat)
  $why = $null
  # every second: the time, the output on the disk; every $Beat — «still on» to the board (the job ended there stops it)
  while (-not $p.WaitForExit([int][Math]::Max(0, [Math]::Min(1000, ($until - [DateTime]::UtcNow).TotalMilliseconds)))) {
    $now = [DateTime]::UtcNow
    if ($now -ge $until) { $why = "дольше $($Job.Timeout) с"; break }
    if ((Get-FileSize $outFile) + (Get-FileSize $errFile) -gt $OutputDiskMax) { $why = "вывода больше $([int]($OutputDiskMax / 1MB)) МБ"; break }
    if ($now -ge $beatAt) {
      $beatAt = $now.AddSeconds($Beat)
      # the request waits no longer than the command's own time
      $wait = [int][Math]::Max(1000, [Math]::Min(15000, ($until - $now).TotalMilliseconds))
      if (-not (Test-StillOn $Job $wait)) { $why = 'ПК не подтвердил задание'; break }
    }
  }
  if ($why) {
    # the whole tree of the command; cmd keeps taskkill's own words off PowerShell's error stream
    try { & cmd.exe /d /c "taskkill.exe /T /F /PID $($p.Id) >nul 2>&1" } catch { }
    $p.WaitForExit(5000) | Out-Null
  }
  $o = Read-Tail $outFile $OutputMax
  $e = Read-Tail $errFile $OutputMax
  # the errors after the output, on a line of their own
  $text = $o.Text
  if ($e.Text) { if ($text -and -not $text.EndsWith("`n")) { $text += "`n" }; $text += $e.Text }
  $cut = $o.Cut -or $e.Cut
  if ($why) { $Lines.Add('exit none'); $text += "`nQED: команда остановлена — $why`n" }
  else {
    $code = $p.ExitCode
    # a cmdlet's error the person would have seen (not hidden by -ErrorAction, not caught; in either stream — `2>&1` puts
    # it in the output) — PowerShell exits with 0 still
    if ($code -eq 0 -and $text -match '(?m)^\s*\+ FullyQualifiedErrorId : (?!NativeCommandError)') { $code = 1 }
    $Lines.Add('exit ' + $code)
  }
  $bytes = $Utf8.GetBytes($text)
  if ($bytes.Length -gt $OutputMax) {
    $start = $bytes.Length - $OutputMax
    while ($start -lt $bytes.Length -and ($bytes[$start] -band 0xC0) -eq 0x80) { $start++ }
    $text = $Utf8.GetString($bytes, $start, $bytes.Length - $start)
    $cut = $true
  }
  if ($cut) { $Lines.Add('cut 1') }
  return $text
  } finally {
    # the command's text and output never stay in the folder, whatever happened
    foreach ($x in @($script, $outFile, $errFile)) { Remove-Item -LiteralPath $x -Force -ErrorAction SilentlyContinue }
  }
}

function Invoke-Update {
  $r = Invoke-Qed 'GET' ('/api/agent/script?os=' + $OsName) -TimeoutMs 120000
  if ($r.Code -ne 200 -or $r.Text -notmatch '(?m)^\$QED_AGENT_VERSION = \d+') { Write-Log "обновление не скачано (код $($r.Code))"; return }
  $new = Join-Path $Dir 'agent.ps1.new'
  [IO.File]::WriteAllText($new, $r.Text, $Utf8Bom)
  Move-Item -LiteralPath $new -Destination (Join-Path $Dir 'agent.ps1') -Force
  Write-Log 'обновлён — перезапуск'
  exit 75
}

# the key was revoked on the PC: the agent leaves the device — unless a new install already put another key here
function Remove-Self {
  $now = if (Test-Path -LiteralPath $KeyFile) { ([IO.File]::ReadAllText($KeyFile)).Trim() } else { '' }
  # a new install put its key here: start again with it (a running new agent keeps the folder — this one leaves then)
  if ($now -ne $Key) { exit 75 }
  Write-Log 'ключ отозван на ПК — мини-агент убирает себя'
  if (-not $env:QED_AGENT_NO_AUTOSTART) { Remove-ItemProperty -Path $RunKey -Name 'QED Agent' -ErrorAction SilentlyContinue }
  foreach ($n in @('key', 'url', 'agent.ps1', 'run.vbs', 'state')) { Remove-Item -LiteralPath (Join-Path $Dir $n) -Force -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $Tmp -Recurse -Force -ErrorAction SilentlyContinue
  exit 0
}

function Invoke-Job([string]$Text) {
  $rows = $Text -split "`r?`n"
  if ($rows.Count -lt 2 -or $rows[0] -ne 'qed-job 1' -or -not ($rows -contains 'end')) { Write-Log 'задание не того вида или пришло не целиком'; return }
  $job = @{ Id = ''; Kind = ''; Confirm = ''; Base = 'home'; Sub = ''; Replace = '0'; Timeout = '120'; Cmd = ''; Files = New-Object System.Collections.ArrayList }
  foreach ($row in $rows) {
    $p = $row.Split(' ')
    switch ($p[0]) {
      'id' { $job.Id = $p[1] }
      'kind' { $job.Kind = $p[1] }
      'confirm' { $job.Confirm = UnB64 $p[1] }
      'base' { $job.Base = $p[1] }
      'dir' { $job.Sub = UnB64 $p[1] }
      'replace' { $job.Replace = $p[1] }
      'timeout' { $job.Timeout = $p[1] }
      'cmd' { $job.Cmd = UnB64 $p[1] }
      'file' { [void]$job.Files.Add(@{ N = $p[1]; Size = $p[2]; Rel = (UnB64 $p[3]) }) }
    }
  }
  if ($job.Id -notmatch '^[A-Za-z0-9_-]+$') { Write-Log 'у задания нет номера'; return }
  if ($job.Timeout -notmatch '^\d+$') { $job.Timeout = '120' }
  if ($job.Base -eq 'abs') { $job.Target = $job.Sub } else { $job.Target = Get-BaseDir $job.Base; if ($job.Sub) { $job.Target = Join-Path $job.Target ($job.Sub.Replace('/', '\')) } }
  $lines = New-Object 'System.Collections.Generic.List[string]'
  $output = ''
  $hasOutput = $false
  try {
    switch ($job.Kind) {
      'update' { Invoke-Update; return }
      'ping' { $lines.Add('host ' + (B64 $HostName)); $lines.Add('desktop ' + (B64 (Get-BaseDir 'desktop'))); $lines.Add('exit 0') }
      'put' { Invoke-Put $job $lines }
      'run' { $o = Invoke-Run $job $lines; if ($null -ne $o) { $output = [string]$o; $hasOutput = $true } }
      default { $lines.Add('error ' + (B64 "этот мини-агент не знает задания «$($job.Kind)» — обнови его: Настройки → Устройства → «Настроить агента»")) }
    }
  } catch {
    # the board learns why at once, not when the job's time is over
    Write-Log ('задание ' + $job.Id + ': ' + $_.Exception.Message)
    $lines.Clear()
    $lines.Add('error ' + (B64 ('мини-агент: ' + $_.Exception.Message)))
    $output = ''
    $hasOutput = $false
  }
  Send-Result $job $lines $output $hasOutput
}

Write-Log "запущен (версия $QED_AGENT_VERSION), доска $Url"
$fails = 0
$online = $false
$lastFail = ''
while ($true) {
  $code = 0
  $text = ''
  $fail = ''
  # the log of a long-lived agent stays small
  try { if ((Test-Path -LiteralPath $LogFile) -and (Get-Item -LiteralPath $LogFile).Length -gt 1MB) { Remove-Item -LiteralPath $LogFile -Force } } catch { }
  try {
    $r = Invoke-Qed 'GET' ("/api/agent/poll?v=$QED_AGENT_VERSION&os=$OsName&host=$HostQ") -TimeoutMs 60000
    $code = $r.Code
    $text = $r.Text
    if ($code -ne 200 -and $code -ne 204) { $fail = "код $code" }
  } catch { $fail = Err-Text $_.Exception }
  # each new reason once, the first one too (the install sends the person here when the agent did not connect)
  if ($fail -and $fail -ne $lastFail) { Write-Log ('доска не ответила: ' + $fail) }
  $lastFail = $fail
  if ($code -eq 200 -or $code -eq 204) {
    $fails = 0
    if (-not $online) { $online = $true; [IO.File]::WriteAllText((Join-Path $Dir 'state'), ('online ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')), $Utf8); Write-Log 'на связи' }
    if ($code -eq 200) {
      try { Invoke-Job $text } catch { Write-Log ('задание: ' + $_.Exception.Message) }
    }
  } elseif ($code -eq 401) {
    if ($text -match 'agent-revoked') { Remove-Self }
    # another install took the device's key: here (then the key file changed) or on another computer
    if ($text -match 'agent-replaced') { Start-Sleep -Seconds 30; Remove-Self }
    $online = $false
    Start-Sleep -Seconds 30
  } else {
    $fails++
    $online = $false
    Start-Sleep -Seconds ([Math]::Min(60, 5 * $fails))
  }
}
