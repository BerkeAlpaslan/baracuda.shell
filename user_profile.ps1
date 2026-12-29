# Load Prompt Config
function Get-ScriptDirectory { Split-Path $MyInvocation.ScriptName }
$PROMPT_CONFIG = Join-Path (Get-ScriptDirectory) 'baracuda.omp.json'
oh-my-posh init pwsh --config $PROMPT_CONFIG | Invoke-Expression

# Zoxide
Invoke-Expression (& { (zoxide init powershell | Out-String) })

# Icons (loaded once the prompt is idle, so the terminal opens faster)
$null = Register-EngineEvent -SourceIdentifier PowerShell.OnIdle -MaxTriggerCount 1 -Action {
    Import-Module -Name Terminal-Icons -Global
}

# PSReadLine
Set-PSReadLineOption -EditMode Emacs
Set-PSReadLineOption -BellStyle None
Set-PSReadLineOption -PredictionSource History
Set-PSReadLineKeyHandler -Chord 'Ctrl+d' -Function DeleteChar

# Fzf
Import-Module PSFzf
Set-PsFzfOption -PSReadLineChordProvider 'Ctrl+f' -PSReadLineChordReverseHistory 'Ctrl+r' 

# Alias
Set-Alias clear cls
Set-Alias ifconfig ipconfig
Set-Alias vim nvim
Set-Alias ll ls
Set-Alias g git
Set-Alias grep rg
Set-Alias sudo gsudo
Set-Alias tig 'C:\Program Files\Git\usr\bin\tig.exe'
Set-Alias less 'C:\Program Files\Git\usr\bin\less.exe'

# Utilities
function touch {
    foreach ($path in $args) {
        if (Test-Path -LiteralPath $path) {
            (Get-Item -LiteralPath $path -Force).LastWriteTime = Get-Date
        } else {
            $null = New-Item -ItemType File -Path $path
        }
    }
}

function which ($command) {
    Get-Command -Name $command -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty Path -ErrorAction SilentlyContinue
}
