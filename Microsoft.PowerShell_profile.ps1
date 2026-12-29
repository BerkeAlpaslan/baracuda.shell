# New-Item -Path $profile -Type File -Force -> Run the command to create Microsoft.Powershell_profile.ps1
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$env:Path += ";$env:USERPROFILE\Appdata\Local\Programs\oh-my-posh\bin"
$env:Path += ";$env:USERPROFILE\.local\bin"
. $env:USERPROFILE\.config\powershell\user_profile.ps1
