# dsh-file-apps-cache: persistent Shell association worker.
# Reads base64 UTF-8 paths on stdin, one per line; writes one JSON array per line on stdout.
# The C# below is DshFileAssociations copied verbatim from @deepseek-ai/dsh-native-command
# so the result shape is byte-identical to the stock implementation.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$csPath = Join-Path $PSScriptRoot 'assoc.cs'
$cs = [IO.File]::ReadAllText($csPath)
Add-Type -ReferencedAssemblies System,System.Core,System.Drawing -TypeDefinition $cs
[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { break }
  $line = $line.Trim()
  if ($line.Length -eq 0) { continue }
  try {
    $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
    $json = ConvertTo-Json -InputObject @([DshFileAssociations]::List($p)) -Depth 4 -Compress
  } catch {
    $json = 'ERR ' + $_.Exception.Message
  }
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}