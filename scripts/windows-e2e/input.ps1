# Reads one command per line: "click X Y" "drag X Y X2 Y2" or "keys VK VK ..." (hex virtual keys pressed together).
Add-Type -Namespace E2E -Name Native -MemberDefinition @'
[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
[DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint type);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
'@
# Real keyboards send a scan code too, and the page's event.code depends on it.
function Send-Key([byte]$key, [uint32]$flags) {
  if ($key -ge 0x25 -and $key -le 0x28) { $flags = $flags -bor 1 } # arrow keys, not the number pad
  [E2E.Native]::keybd_event($key, [byte][E2E.Native]::MapVirtualKey($key, 0), $flags, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 30
}
[Console]::Out.WriteLine('ready')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $parts = $line.Split(' ')
  if ($parts[0] -eq 'click') {
    [void][E2E.Native]::SetCursorPos([int]$parts[1], [int]$parts[2])
    [E2E.Native]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    [E2E.Native]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
  } elseif ($parts[0] -eq 'drag') {
    $x, $y, $x2, $y2 = $parts[1..4] | ForEach-Object { [int]$_ }
    [void][E2E.Native]::SetCursorPos($x, $y)
    Start-Sleep -Milliseconds 100
    [E2E.Native]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    foreach ($step in 1..20) {
      Start-Sleep -Milliseconds 30
      [void][E2E.Native]::SetCursorPos($x + ($x2 - $x) * $step / 20, $y + ($y2 - $y) * $step / 20)
      [E2E.Native]::mouse_event(1, 0, 0, 0, [UIntPtr]::Zero)
    }
    Start-Sleep -Milliseconds 300
    [E2E.Native]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
  } else {
    $keys = $parts[1..($parts.Length - 1)] | ForEach-Object { [Convert]::ToByte($_, 16) }
    foreach ($key in $keys) { Send-Key $key 0 }
    [array]::Reverse($keys)
    foreach ($key in $keys) { Send-Key $key 2 }
  }
  [Console]::Out.WriteLine('done')
}
