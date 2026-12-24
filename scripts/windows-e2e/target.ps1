# A plain text box that stands in for "the app you were typing in". Saves its text to $Out.
param([string]$Out)
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form -Property @{ Text = 'Paste target'; TopMost = $true; StartPosition = 'Manual'; Left = 20; Top = 20; Width = 340; Height = 220 }
$box = New-Object System.Windows.Forms.TextBox -Property @{ Multiline = $true; Dock = 'Fill' }
$box.Add_TextChanged({ [IO.File]::WriteAllText($Out, $box.Text) })
$form.Controls.Add($box)
$form.Add_Shown({ [IO.File]::WriteAllText($Out, '') })
[System.Windows.Forms.Application]::Run($form)
