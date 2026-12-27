param([ValidateRange(1024,65535)][int]$Port=11434,[ref]$StartedProcess)
$ErrorActionPreference='Stop'
$dir='D:\dsh-workspace\ollama-0342'
$base="http://127.0.0.1:$Port/api"
$listener=Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
$started=$false
if(!$listener){
  $hostBefore=$env:OLLAMA_HOST; $cloudBefore=$env:OLLAMA_NO_CLOUD
  try {
    $env:OLLAMA_HOST="127.0.0.1:$Port"; $env:OLLAMA_NO_CLOUD='1'
    $log=Join-Path $env:TEMP "dsh-embed-$Port-$PID"
    $proc=Start-Process "$dir\ollama.exe" -ArgumentList serve -WorkingDirectory $dir -WindowStyle Hidden -PassThru -RedirectStandardError "$log.err" -RedirectStandardOutput "$log.out"
    if($null -ne $StartedProcess){$StartedProcess.Value=$proc}
    $started=$true
  } finally { $env:OLLAMA_HOST=$hostBefore; $env:OLLAMA_NO_CLOUD=$cloudBefore }
  $until=[datetime]::UtcNow.AddSeconds(10)
  do {
    if($proc.HasExited){throw 'Ollama exited during startup'}
    $listener=Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
    if(!$listener){Start-Sleep -Milliseconds 250}
  } until($listener -or [datetime]::UtcNow -gt $until)
}
if(@($listener).Count -ne 1 -or $listener.LocalAddress -ne '127.0.0.1' -or (Get-Process -Id $listener.OwningProcess).Path -ne "$dir\ollama.exe"){throw 'Local Ollama listener unavailable or unexpected'}
if((Invoke-RestMethod "$base/tags" -MaximumRedirection 0 -TimeoutSec 5).models.name -notcontains 'bge-m3:latest'){throw 'Local bge-m3 missing'}
$times=@();$nonce=[guid]::NewGuid().ToString('N')
foreach($i in 1..5){
 $t=[Diagnostics.Stopwatch]::StartNew()
 $r=Invoke-RestMethod "$base/embed" -MaximumRedirection 0 -Method Post -ContentType 'application/json' -Body (@{model='bge-m3';input=@("local readiness $nonce $i");keep_alive='2h'}|ConvertTo-Json -Compress) -TimeoutSec 35
 if($r.embeddings[0].Count -ne 1024){throw 'Unexpected dimensions'}
 $times+=$t.ElapsedMilliseconds
 if($times[-1] -lt 900){break}
}
@{started=$started;serverPid=$listener.OwningProcess;probeMs=$times;ready=($times[-1] -lt 900)}|ConvertTo-Json -Compress
if($times[-1] -ge 900){throw 'Embedding still slow'}
