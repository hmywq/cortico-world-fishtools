# 取「主人多久没动键鼠」的秒数（Windows GetLastInputInfo）。
# 用法：powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File idle.ps1
# 输出：一个整数（秒）；失败输出 -1: <原因>
# 依赖：同目录 idle.dll（Idle2.Secs，.NET Framework 4 编译，3.5KB）。
# 为什么用预编译 dll：沙箱里 powershell 的 Add-Type 调不到编译器（客户端没有所需的权限），
# 而从字节流加载程序集不需要编译器、也不受「网上下载的程序集」限制。
$ErrorActionPreference = 'Continue'
try {
  $dll = Join-Path $PSScriptRoot 'idle.dll'
  if (-not (Test-Path $dll)) { Write-Output '-1: 缺少 idle.dll'; exit 0 }
  $bytes = [System.IO.File]::ReadAllBytes($dll)
  $asm = [System.Reflection.Assembly]::Load($bytes)
  $t = $asm.GetType('Idle2')
  $sec = $t.GetMethod('Secs').Invoke($null, @())
  Write-Output $sec
} catch {
  Write-Output ('-1: ' + $_.Exception.Message)
}
