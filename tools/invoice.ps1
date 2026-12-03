# Create an invoice that a client can pay online (Windows). Same server call as tools/invoice.sh.
#
# Easiest: double-click tools\invoice.cmd and answer the questions.
# Or from PowerShell:
#   .\tools\invoice.ps1 -Name "Client Name" -Email client@example.com -Amount 1250.00 -Description "2025 individual tax return" -Lang en -Send
#
# The admin token is read from the HANSOL_ADMIN_TOKEN environment variable. If it is not set, the script asks for it
# without showing what you type. It is never passed on the command line or written to disk.
# -DryRun shows what would be sent without contacting the server. -Yes skips the final confirmation.
# Set HANSOL_PAY_API to point at another deployment (for example a test project).
param(
  [string]$Name, [string]$Email, [string]$Amount, [string]$Description,
  [ValidateSet("", "en", "ko")][string]$Lang = "",
  [switch]$Send, [switch]$NoSend, [switch]$DryRun, [switch]$Yes
)
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$api = if ($env:HANSOL_PAY_API) { $env:HANSOL_PAY_API } else { "https://qxzqwxlzbsxzlmwbuhet.supabase.co/functions/v1/pay" }

function Ask([string]$prompt, [string]$default = "") {
  $suffix = if ($default) { " [$default]" } else { "" }
  $v = Read-Host "$prompt$suffix"
  if (-not $v) { $v = $default }
  return $v.Trim()
}

while (-not $Name) { $Name = Ask "Client name" }
while ($Email -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') { if ($Email) { Write-Host "That does not look like an email address." }; $Email = Ask "Client email" }
while ($true) {
  if (-not $Amount) { $Amount = Ask "Amount in US dollars (e.g. 1250 or 1250.00)" }
  $a = $Amount.Replace(",", "").Replace("$", "").Trim()
  if ($a -match '^\d+(\.\d{1,2})?$') {
    $parts = $a.Split(".")
    $cents = [int64]$parts[0] * 100 + $(if ($parts.Length -gt 1) { [int64]($parts[1].PadRight(2, "0")) } else { 0 })
    if ($cents -ge 100 -and $cents -le 5000000) { break }
  }
  Write-Host "Amount must be between 1.00 and 50000.00, like 1250 or 1250.00."; $Amount = ""
}
while (-not $Description) { $Description = Ask "Description shown to the client" }
while ($Lang -ne "en" -and $Lang -ne "ko") { $Lang = Ask "Client language: en or ko" "en" }
if (-not $Send -and -not $NoSend) { $Send = (Ask "Email the pay link to the client? y/n" "n") -match '^[yY]' }

$body = [ordered]@{ client_name = $Name; client_email = $Email; description = $Description;
                    amount_cents = $cents; lang = $Lang; send_email = [bool]$Send } | ConvertTo-Json -Compress

Write-Host ""
Write-Host ("Client:      {0} <{1}>" -f $Name, $Email)
Write-Host ("Amount:      `${0:N2}" -f ($cents / 100))
Write-Host ("Description: {0}" -f $Description)
Write-Host ("Language:    {0}    Email the link: {1}" -f $Lang, $(if ($Send) { "yes" } else { "no" }))
if ($DryRun) { Write-Host ""; Write-Host "Dry run, nothing sent. Request body:"; Write-Host $body; exit 0 }
if (-not $Yes -and (Ask "Create this invoice? y/n" "n") -notmatch '^[yY]') { Write-Host "Cancelled."; exit 1 }

$token = $env:HANSOL_ADMIN_TOKEN
if (-not $token) {
  $sec = Read-Host "Admin token (not shown)" -AsSecureString
  $token = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}
if ($token.Length -lt 32) { Write-Host "The admin token must be at least 32 characters (the server ignores shorter tokens)."; exit 2 }

try {
  $r = Invoke-RestMethod -Method Post -Uri "$api/admin/invoice" -ContentType "application/json; charset=utf-8" `
       -Headers @{ Authorization = "Bearer $token" } -Body ([Text.Encoding]::UTF8.GetBytes($body))
} catch {
  $code = 0; try { $code = [int]$_.Exception.Response.StatusCode } catch {}
  if ($code -eq 401) { Write-Host "Wrong admin token (401). Check HANSOL_ADMIN_TOKEN. 10 wrong tries in an hour block this address."; exit 1 }
  if ($code -eq 429) { Write-Host "Blocked for now after too many wrong tokens (429). Try again in an hour."; exit 1 }
  $msg = $_.ErrorDetails.Message; if (-not $msg) { $msg = $_.Exception.Message }
  Write-Host "Request failed: $msg"; exit 1
}
if (-not $r.ok) { Write-Host "Error: $($r.error)"; exit 1 }
Write-Host ""
Write-Host "Invoice id: $($r.id)"
Write-Host "Pay link:   $($r.pay_url)"
try { Set-Clipboard -Value $r.pay_url; Write-Host "(The pay link is copied to the clipboard.)" } catch {}
if ($r.emailed) { Write-Host "The link was emailed to the client." }
elseif ($Send) { Write-Host "The email was NOT sent (check RESEND_API_KEY). Send the link yourself." }
