# Lazy speech worker: a persistent Windows SAPI (System.Speech) speaker.
# Protocol: one JSON object per line on stdin; one JSON event per line on stdout.
#   -> {"cmd":"speak","id":"1","b64":"<utf8 base64>","voice":"","rate":0,"volume":100}
#   -> {"cmd":"stop"} / {"cmd":"voices"} / {"cmd":"quit"}
#   <- {"event":"ready","voices":[...]} / started / done / cancelled / error
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}

function Write-Event {
  param([hashtable]$Payload)
  $json = $Payload | ConvertTo-Json -Compress -Depth 4
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

try {
  Add-Type -AssemblyName System.Speech
  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
} catch {
  Write-Event @{ event = 'fatal'; message = $_.Exception.Message }
  exit 1
}

function Get-Voices {
  $names = @()
  foreach ($v in $synth.GetInstalledVoices()) {
    if ($v.Enabled) { $names += [string]$v.VoiceInfo.Name }
  }
  return $names
}

$utf8 = [System.Text.Encoding]::UTF8
$reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$currentId = $null
$speaking = $false
$cancelled = $false
$sawSpeaking = $false
$startedAt = [DateTime]::UtcNow
$stateReady = [System.Speech.Synthesis.SynthesizerState]::Ready

Write-Event @{ event = 'ready'; voices = @(Get-Voices); pid = $PID }

while ($true) {
  $task = $reader.ReadLineAsync()
  while (-not $task.IsCompleted) {
    if ($speaking) {
      try { $st = $synth.State } catch { $st = $stateReady }
      if ($st -ne $stateReady) { $sawSpeaking = $true }
      $elapsed = ([DateTime]::UtcNow - $startedAt).TotalMilliseconds
      if ($cancelled) {
        if ($st -eq $stateReady -or $elapsed -gt 1500) {
          Write-Event @{ event = 'cancelled'; id = $currentId }
          $speaking = $false; $cancelled = $false; $currentId = $null
        }
      } elseif ($st -eq $stateReady -and ($sawSpeaking -or $elapsed -gt 2000)) {
        Write-Event @{ event = 'done'; id = $currentId }
        $speaking = $false; $currentId = $null
      }
    }
    Start-Sleep -Milliseconds 20
  }

  $line = $task.Result
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }

  try { $msg = $line | ConvertFrom-Json } catch {
    Write-Event @{ event = 'error'; id = $null; message = 'invalid json from daemon' }
    continue
  }

  $cmd = [string]$msg.cmd
  if ($cmd -eq 'quit') { break }

  if ($cmd -eq 'stop') {
    if ($speaking) {
      $cancelled = $true
      try { $synth.SpeakAsyncCancelAll() } catch {}
    }
    continue
  }

  if ($cmd -eq 'voices') {
    Write-Event @{ event = 'voices'; voices = @(Get-Voices) }
    continue
  }

  if ($cmd -eq 'speak') {
    if ($speaking) {
      try { $synth.SpeakAsyncCancelAll() } catch {}
      Write-Event @{ event = 'cancelled'; id = $currentId }
      $speaking = $false; $cancelled = $false; $currentId = $null
    }
    $id = [string]$msg.id
    try {
      $text = $utf8.GetString([Convert]::FromBase64String([string]$msg.b64))
      $voiceName = [string]$msg.voice
      if ($voiceName.Length -gt 0) {
        $found = $false
        foreach ($v in $synth.GetInstalledVoices()) {
          if ($v.Enabled -and $v.VoiceInfo.Name -ieq $voiceName) { $found = $true; break }
        }
        if (-not $found) { throw "Voice not installed: $voiceName" }
        $synth.SelectVoice($voiceName)
      }
      $synth.Rate = [int]$msg.rate
      $synth.Volume = [int]$msg.volume
      $currentId = $id
      $speaking = $true
      $cancelled = $false
      $sawSpeaking = $false
      $startedAt = [DateTime]::UtcNow
      Write-Event @{ event = 'started'; id = $id; voice = [string]$synth.Voice.Name }
      $synth.SpeakAsync($text) | Out-Null
    } catch {
      $speaking = $false; $cancelled = $false; $currentId = $null
      Write-Event @{ event = 'error'; id = $id; message = $_.Exception.Message }
    }
  }
}
