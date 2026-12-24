# Reads one command per line: "click X Y" or "keys VK VK ..." (hex virtual keys pressed together).
Add-Type -Namespace E2E -Name Native -MemberDefinition @'
[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
'@
[Console]::Out.WriteLine('ready')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $parts = $line.Split(' ')
  if ($parts[0] -eq 'click') {
    [void][E2E.Native]::SetCursorPos([int]$parts[1], [int]$parts[2])
    [E2E.Native]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    [E2E.Native]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
  } else {
    $keys = $parts[1..($parts.Length - 1)] | ForEach-Object { [Convert]::ToByte($_, 16) }
    foreach ($key in $keys) { [E2E.Native]::keybd_event($key, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 30 }
    [array]::Reverse($keys)
    foreach ($key in $keys) { [E2E.Native]::keybd_event($key, 0, 2, [UIntPtr]::Zero); Start-Sleep -Milliseconds 30 }
  }
  [Console]::Out.WriteLine('done')
}
