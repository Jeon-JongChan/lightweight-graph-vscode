#Requires -Version 5.1
<#
.SYNOPSIS
    Lightweight Graph MCP의 Antigravity · Codex · Claude · Cursor · VS Code 전역 MCP 및 스킬 설정을 자동화한다.
#>
param(
    [ValidateSet('Setup', 'ServeMcp', 'Paths', 'Status')]
    [string]$Action = 'Setup',
    [string]$WorkspaceRoot = '',
    [string]$NodePath = ''
)

$ErrorActionPreference = 'Stop'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $Utf8NoBom

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$PortableNode = Join-Path $ProjectRoot '.tools\.build\nodejs\node\node.exe'
$ServerJs = Join-Path $ProjectRoot 'dist\mcp\server.js'
$SkillSourceFile = Join-Path $ProjectRoot 'resources\SKILL.md'

function Resolve-NodeExe {
    <# 확장에서 전달한 런타임을 우선하고 CLI에서는 로컬·시스템 Node.js를 찾는다. #>
    if ($NodePath) {
        if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) {
            throw "전달된 Node.js 런타임이 없습니다: $NodePath"
        }
        return $NodePath
    }
    if (Test-Path -LiteralPath $PortableNode) {
        return $PortableNode
    }
    $sysNode = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($sysNode) {
        return $sysNode.Source
    }
    $nodeScript = Join-Path $ProjectRoot '.tools\.build\nodejs.ps1'
    if (Test-Path -LiteralPath $nodeScript) {
        & $nodeScript -Action install | Out-Host
        if (Test-Path -LiteralPath $PortableNode) {
            return $PortableNode
        }
    }
    throw 'Node.js 런타임을 찾지 못했습니다. VS Code의 전역 연결 메뉴를 사용하거나 Node.js를 설치하세요.'
}

function Write-Utf8File([string]$Path, [string]$Content) {
    <# 디렉터리를 보장하고 UTF-8(BOM 없음)로 파일을 기록한다. #>
    $parent = Split-Path -Parent $Path
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    [System.IO.File]::WriteAllText($Path, $Content, $Utf8NoBom)
}

function Backup-ConfigFile([string]$Path) {
    <# 기존 설정 파일을 덮어쓰기 전에 백업 사본을 남긴다. #>
    if (Test-Path -LiteralPath $Path) {
        $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
        Copy-Item -LiteralPath $Path -Destination "$Path.$stamp.bak" -Force
    }
}

function Update-JsonMcpConfig([string]$ConfigPath, [string]$ServerKey, [string]$CommandPath, [string[]]$CommandArgs, [switch]$IncludeVsCodeType) {
    <# JSON 기반 MCP 설정(Antigravity, Claude, Cursor, VS Code)에 lightweight-graph-mcp 항목을 기존 사용자 옵션을 보존하며 병합한다. #>
    $rootObj = [ordered]@{}
    if (Test-Path -LiteralPath $ConfigPath) {
        $raw = [System.IO.File]::ReadAllText($ConfigPath, $Utf8NoBom).Trim()
        if ($raw) {
            try {
                $parsed = ConvertFrom-Json $raw
            } catch {
                throw "기존 JSON 설정을 해석하지 못해 파일을 유지합니다: $ConfigPath"
            }
            if ($null -eq $parsed -or -not ($parsed -is [pscustomobject])) {
                throw "기존 JSON 최상위 구조가 객체가 아니므로 파일을 유지합니다: $ConfigPath"
            }
            foreach ($prop in $parsed.PSObject.Properties) {
                $rootObj[$prop.Name] = $prop.Value
            }
        }
    }

    $servers = [ordered]@{}
    if ($rootObj.Contains($ServerKey) -and $null -ne $rootObj[$ServerKey]) {
        if (-not ($rootObj[$ServerKey] -is [pscustomobject])) {
            throw "기존 JSON의 '$ServerKey' 항목이 객체가 아니므로 파일을 유지합니다: $ConfigPath"
        }
        foreach ($prop in $rootObj[$ServerKey].PSObject.Properties) {
            $servers[$prop.Name] = $prop.Value
        }
    }

    $entry = [ordered]@{}
    if ($servers.Contains('lightweight-graph-mcp') -and $null -ne $servers['lightweight-graph-mcp']) {
        $existingEntry = $servers['lightweight-graph-mcp']
        if (-not ($existingEntry -is [pscustomobject])) {
            throw "기존 lightweight-graph-mcp 항목이 객체가 아니므로 파일을 유지합니다: $ConfigPath"
        }
        foreach ($prop in $existingEntry.PSObject.Properties) {
            $entry[$prop.Name] = $prop.Value
        }
    }

    if ($IncludeVsCodeType) {
        $entry['type'] = 'stdio'
    }
    $entry['command'] = $CommandPath
    $entry['args'] = $CommandArgs

    $runtimeEnv = [ordered]@{}
    if ($entry.Contains('env') -and $null -ne $entry['env']) {
        if (-not ($entry['env'] -is [pscustomobject])) {
            throw "기존 lightweight-graph-mcp.env 항목이 객체가 아니므로 파일을 유지합니다: $ConfigPath"
        }
        foreach ($prop in $entry['env'].PSObject.Properties) {
            $runtimeEnv[$prop.Name] = $prop.Value
        }
    }
    $runtimeEnv['ELECTRON_RUN_AS_NODE'] = '1'
    $entry['env'] = [pscustomobject]$runtimeEnv

    $servers['lightweight-graph-mcp'] = [pscustomobject]$entry
    $rootObj[$ServerKey] = [pscustomobject]$servers

    if (Test-Path -LiteralPath $ConfigPath) {
        Backup-ConfigFile -Path $ConfigPath
    }
    $json = ([pscustomobject]$rootObj) | ConvertTo-Json -Depth 20
    Write-Utf8File -Path $ConfigPath -Content ($json + "`r`n")
}

function Split-TomlInlineTableEntries([string]$InnerText) {
    <# TOML 인라인 테이블 본문을 따옴표·중첩 괄호를 고려해 쉼표 단위로 분리한다. #>
    $entries = New-Object System.Collections.Generic.List[string]
    $current = New-Object System.Text.StringBuilder
    $inDouble = $false
    $inSingle = $false
    $escaped = $false
    $braceDepth = 0
    $bracketDepth = 0

    for ($i = 0; $i -lt $InnerText.Length; $i++) {
        $ch = $InnerText[$i]
        if ($inDouble) {
            [void]$current.Append($ch)
            if ($escaped) {
                $escaped = $false
            } elseif ($ch -eq '\') {
                $escaped = $true
            } elseif ($ch -eq '"') {
                $inDouble = $false
            }
            continue
        }
        if ($inSingle) {
            [void]$current.Append($ch)
            if ($ch -eq "'") {
                $inSingle = $false
            }
            continue
        }
        if ($ch -eq '"') { $inDouble = $true; [void]$current.Append($ch); continue }
        if ($ch -eq "'") { $inSingle = $true; [void]$current.Append($ch); continue }
        if ($ch -eq '{') { $braceDepth++; [void]$current.Append($ch); continue }
        if ($ch -eq '}') {
            $braceDepth--
            if ($braceDepth -lt 0) { throw '인라인 테이블 중괄호 짝이 맞지 않습니다.' }
            [void]$current.Append($ch)
            continue
        }
        if ($ch -eq '[') { $bracketDepth++; [void]$current.Append($ch); continue }
        if ($ch -eq ']') {
            $bracketDepth--
            if ($bracketDepth -lt 0) { throw '인라인 테이블 대괄호 짝이 맞지 않습니다.' }
            [void]$current.Append($ch)
            continue
        }
        if ($ch -eq ',' -and $braceDepth -eq 0 -and $bracketDepth -eq 0) {
            $item = $current.ToString().Trim()
            if ($item) { $entries.Add($item) }
            [void]$current.Clear()
            continue
        }
        [void]$current.Append($ch)
    }

    if ($inDouble -or $inSingle -or $braceDepth -ne 0 -or $bracketDepth -ne 0) {
        throw '닫히지 않은 TOML 인라인 테이블 형식입니다.'
    }
    $tail = $current.ToString().Trim()
    if ($tail) { $entries.Add($tail) }
    return $entries
}

function Merge-TomlInlineEnvLine([string]$Line) {
    <# 단일 행 TOML 인라인 env 테이블에 기존 키를 보존하며 ELECTRON_RUN_AS_NODE = "1"을 병합한다. #>
    $m = [regex]::Match($Line, '^(?<indent>\s*)env\s*=\s*\{(?<body>.*)\}\s*(?<comment>#.*)?$')
    if (-not $m.Success) {
        throw "안전하게 병합할 수 없는 TOML env 형식입니다: $Line"
    }
    $entries = Split-TomlInlineTableEntries -InnerText $m.Groups['body'].Value
    $merged = New-Object System.Collections.Generic.List[string]
    $found = $false
    foreach ($entry in $entries) {
        $kv = [regex]::Match($entry, '^(?<key>(?:"(?:[^"\\]|\\.)*"|''[^'']*''|[A-Za-z0-9_-]+))\s*=\s*(?<val>.+)$')
        if (-not $kv.Success) {
            throw "해석할 수 없는 TOML 인라인 env 항목입니다: $entry"
        }
        $rawKey = $kv.Groups['key'].Value.Trim()
        $unquoted = $rawKey.Trim('"', "'")
        if ($unquoted -eq 'ELECTRON_RUN_AS_NODE') {
            $merged.Add('ELECTRON_RUN_AS_NODE = "1"')
            $found = $true
        } else {
            $merged.Add($entry)
        }
    }
    if (-not $found) {
        $merged.Add('ELECTRON_RUN_AS_NODE = "1"')
    }
    $comment = if ($m.Groups['comment'].Success) { ' ' + $m.Groups['comment'].Value } else { '' }
    return ($m.Groups['indent'].Value + 'env = { ' + ($merged -join ', ') + ' }' + $comment)
}

function Update-CodexConfig([string]$ConfigPath, [string]$CommandPath, [string[]]$CommandArgs) {
    <# Codex config.toml의 [mcp_servers.lightweight-graph-mcp] 섹션을 기존 사용자 옵션을 보존하며 병합한다. #>
    $escapedCmd = $CommandPath.Replace('\', '\\')
    $escapedArgs = ($CommandArgs | ForEach-Object { '"' + $_.Replace('\', '\\') + '"' }) -join ', '
    $cmdLine = "command = `"$escapedCmd`""
    $argsLine = "args = [$escapedArgs]"

    $existing = ''
    if (Test-Path -LiteralPath $ConfigPath) {
        $existing = [System.IO.File]::ReadAllText($ConfigPath, $Utf8NoBom)
    }

    $lines = if ($existing.Length -gt 0) { @($existing -split "`r?`n", -1) } else { @() }
    # 끝 빈 줄이 split으로 하나 늘어난 경우 정규화한다.
    while ($lines.Count -gt 0 -and $lines[$lines.Count - 1] -eq '') {
        if ($lines.Count -eq 1) { $lines = @() } else { $lines = $lines[0..($lines.Count - 2)] }
    }

    $sections = New-Object System.Collections.Generic.List[object]
    $curName = ''
    $curHeader = $null
    $curLines = New-Object System.Collections.Generic.List[string]
    foreach ($line in $lines) {
        $hm = [regex]::Match($line, '^\s*\[(?<name>[^\[\]]+)\]\s*(?:#.*)?$')
        if ($hm.Success) {
            $sections.Add([pscustomobject]@{ Name = $curName; Header = $curHeader; Lines = $curLines })
            $curName = $hm.Groups['name'].Value.Trim()
            $curHeader = $line
            $curLines = New-Object System.Collections.Generic.List[string]
        } else {
            $curLines.Add($line)
        }
    }
    $sections.Add([pscustomobject]@{ Name = $curName; Header = $curHeader; Lines = $curLines })

    $mainSections = @($sections | Where-Object { $_.Name -eq 'mcp_servers.lightweight-graph-mcp' })
    $envSections = @($sections | Where-Object { $_.Name -eq 'mcp_servers.lightweight-graph-mcp.env' })
    if ($mainSections.Count -gt 1) {
        throw "중복된 [mcp_servers.lightweight-graph-mcp] 섹션이 있어 갱신을 중단합니다: $ConfigPath"
    }
    if ($envSections.Count -gt 1) {
        throw "중복된 [mcp_servers.lightweight-graph-mcp.env] 섹션이 있어 갱신을 중단합니다: $ConfigPath"
    }

    $hasEnvTable = ($envSections.Count -eq 1)
    if ($hasEnvTable) {
        $envSec = $envSections[0]
        $newEnvLines = New-Object System.Collections.Generic.List[string]
        $envUpdated = $false
        foreach ($l in $envSec.Lines) {
            if ($l -match '^\s*(?:"ELECTRON_RUN_AS_NODE"|''ELECTRON_RUN_AS_NODE''|ELECTRON_RUN_AS_NODE)\s*=') {
                $newEnvLines.Add('ELECTRON_RUN_AS_NODE = "1"')
                $envUpdated = $true
            } else {
                $newEnvLines.Add($l)
            }
        }
        if (-not $envUpdated) {
            $insertAt = $newEnvLines.Count
            while ($insertAt -gt 0 -and [string]::IsNullOrWhiteSpace($newEnvLines[$insertAt - 1])) { $insertAt-- }
            $newEnvLines.Insert($insertAt, 'ELECTRON_RUN_AS_NODE = "1"')
        }
        $envSec.Lines = $newEnvLines
    }

    if ($mainSections.Count -eq 1) {
        $mainSec = $mainSections[0]
        $newMainLines = New-Object System.Collections.Generic.List[string]
        $hasCmd = $false
        $hasArgs = $false
        $hasTimeout = $false
        $hasInlineEnv = $false

        for ($i = 0; $i -lt $mainSec.Lines.Count; $i++) {
            $l = $mainSec.Lines[$i]
            if ($l -match '"""|''''''') {
                throw "멀티라인 TOML 문자열은 자동 병합을 지원하지 않아 파일을 유지합니다: $ConfigPath"
            }
            if ($l -match '^\s*command\s*=') {
                $newMainLines.Add($cmdLine)
                $hasCmd = $true
                continue
            }
            if ($l -match '^\s*args\s*=') {
                # 여러 줄 배열이면 닫는 대괄호까지 건너뛴다.
                $acc = $l
                while ($acc -notmatch '\]\s*(?:#.*)?$' -and ($i + 1) -lt $mainSec.Lines.Count) {
                    $i++
                    $acc += "`n" + $mainSec.Lines[$i]
                }
                if ($acc -notmatch '\]\s*(?:#.*)?$') {
                    throw "닫히지 않은 TOML args 배열이 있어 파일을 유지합니다: $ConfigPath"
                }
                $newMainLines.Add($argsLine)
                $hasArgs = $true
                continue
            }
            if ($l -match '^\s*startup_timeout_sec\s*=') {
                $hasTimeout = $true
                $newMainLines.Add($l)
                continue
            }
            if ($l -match '^\s*env\s*=') {
                if ($hasEnvTable) {
                    throw "인라인 env와 [mcp_servers.lightweight-graph-mcp.env]가 동시에 존재하여 파일을 유지합니다: $ConfigPath"
                }
                $newMainLines.Add((Merge-TomlInlineEnvLine -Line $l))
                $hasInlineEnv = $true
                continue
            }
            $newMainLines.Add($l)
        }

        $insertAt = $newMainLines.Count
        while ($insertAt -gt 0 -and [string]::IsNullOrWhiteSpace($newMainLines[$insertAt - 1])) { $insertAt-- }
        $toAppend = New-Object System.Collections.Generic.List[string]
        if (-not $hasCmd) { $toAppend.Add($cmdLine) }
        if (-not $hasArgs) { $toAppend.Add($argsLine) }
        if (-not $hasTimeout) { $toAppend.Add('startup_timeout_sec = 30') }
        if (-not $hasEnvTable -and -not $hasInlineEnv) { $toAppend.Add('env = { ELECTRON_RUN_AS_NODE = "1" }') }
        for ($k = 0; $k -lt $toAppend.Count; $k++) {
            $newMainLines.Insert($insertAt + $k, $toAppend[$k])
        }
        $mainSec.Lines = $newMainLines
    } else {
        $newLines = New-Object System.Collections.Generic.List[string]
        $newLines.Add($cmdLine)
        $newLines.Add($argsLine)
        $newLines.Add('startup_timeout_sec = 30')
        if (-not $hasEnvTable) {
            $newLines.Add('env = { ELECTRON_RUN_AS_NODE = "1" }')
        }
        $lastSec = $sections[$sections.Count - 1]
        if (($lastSec.Header -ne $null -or $lastSec.Lines.Count -gt 0) -and ($lastSec.Lines.Count -eq 0 -or -not [string]::IsNullOrWhiteSpace($lastSec.Lines[$lastSec.Lines.Count - 1]))) {
            $lastSec.Lines.Add('')
        }
        $sections.Add([pscustomobject]@{
            Name = 'mcp_servers.lightweight-graph-mcp'
            Header = '[mcp_servers.lightweight-graph-mcp]'
            Lines = $newLines
        })
    }

    $outLines = New-Object System.Collections.Generic.List[string]
    foreach ($sec in $sections) {
        if ($null -ne $sec.Header) { $outLines.Add($sec.Header) }
        foreach ($l in $sec.Lines) { $outLines.Add($l) }
    }
    $updated = ($outLines -join "`r`n").TrimEnd("`r", "`n") + "`r`n"

    if (Test-Path -LiteralPath $ConfigPath) {
        Backup-ConfigFile -Path $ConfigPath
    }
    Write-Utf8File -Path $ConfigPath -Content $updated
}

function Install-SkillLinks {
    <# Antigravity, Codex, Agents, Claude, Cursor 스킬 디렉터리에 SKILL.md를 배포한다. #>
    $skillContent = [System.IO.File]::ReadAllText($SkillSourceFile, $Utf8NoBom)
    $targets = @(
        (Join-Path $HOME '.gemini\config\skills\lightweight-graph-mcp\SKILL.md'),
        (Join-Path $HOME '.gemini\skills\lightweight-graph-mcp\SKILL.md'),
        (Join-Path $HOME '.codex\skills\lightweight-graph-mcp\SKILL.md'),
        (Join-Path $HOME '.agents\skills\lightweight-graph-mcp\SKILL.md'),
        (Join-Path $HOME '.cursor\skills\lightweight-graph-mcp\SKILL.md'),
        (Join-Path $HOME '.claude\skills\lightweight-graph-mcp\SKILL.md')
    )
    foreach ($target in $targets) {
        Write-Utf8File -Path $target -Content $skillContent
    }
    return $targets
}

$nodeExe = Resolve-NodeExe

switch ($Action) {
    'ServeMcp' {
        $targetRoot = if ($WorkspaceRoot) { $WorkspaceRoot } else { (Get-Location).Path }
        & $nodeExe $ServerJs $targetRoot
        exit $LASTEXITCODE
    }
    'Paths' {
        [pscustomobject]@{
            ProjectRoot = $ProjectRoot
            NodeExe = $nodeExe
            ServerJs = $ServerJs
            SkillFile = $SkillSourceFile
            AntigravityMcpConfig = (Join-Path $HOME '.gemini\config\mcp_config.json')
            CodexConfig = (Join-Path $HOME '.codex\config.toml')
        } | ConvertTo-Json -Depth 5
        exit 0
    }
    'Status' {
        $agConfig = Join-Path $HOME '.gemini\config\mcp_config.json'
        $codexConfig = Join-Path $HOME '.codex\config.toml'
        $agSkill = Join-Path $HOME '.gemini\config\skills\lightweight-graph-mcp\SKILL.md'
        $codexSkill = Join-Path $HOME '.codex\skills\lightweight-graph-mcp\SKILL.md'
        [pscustomobject]@{
            NodeReady = (Test-Path -LiteralPath $nodeExe)
            BundleReady = (Test-Path -LiteralPath $ServerJs)
            AntigravityMcpRegistered = (Test-Path -LiteralPath $agConfig) -and ([System.IO.File]::ReadAllText($agConfig) -match 'lightweight-graph-mcp')
            CodexMcpRegistered = (Test-Path -LiteralPath $codexConfig) -and ([System.IO.File]::ReadAllText($codexConfig) -match 'lightweight-graph-mcp')
            AntigravitySkillInstalled = (Test-Path -LiteralPath $agSkill)
            CodexSkillInstalled = (Test-Path -LiteralPath $codexSkill)
        } | ConvertTo-Json -Depth 5
        exit 0
    }
    'Setup' {
        if (-not (Test-Path -LiteralPath $ServerJs)) {
            Push-Location $ProjectRoot
            try {
                & (Join-Path $ProjectRoot '.tools\.build\npm.cmd') run bundle | Out-Host
            } finally {
                Pop-Location
            }
        }

        $mcpArgs = @($ServerJs)
        $jsonTargets = @(
            @{ Path = (Join-Path $HOME '.gemini\config\mcp_config.json'); Key = 'mcpServers'; VsCode = $false },
            @{ Path = (Join-Path $HOME '.gemini\settings.json'); Key = 'mcpServers'; VsCode = $false },
            @{ Path = (Join-Path $HOME '.cursor\mcp.json'); Key = 'mcpServers'; VsCode = $false },
            @{ Path = (Join-Path $HOME '.claude.json'); Key = 'mcpServers'; VsCode = $false },
            @{ Path = (Join-Path $env:APPDATA 'Code\User\mcp.json'); Key = 'servers'; VsCode = $true }
        )

        foreach ($t in $jsonTargets) {
            Update-JsonMcpConfig -ConfigPath $t.Path -ServerKey $t.Key -CommandPath $nodeExe -CommandArgs $mcpArgs -IncludeVsCodeType:([bool]$t.VsCode)
        }

        $codexPath = Join-Path $HOME '.codex\config.toml'
        Update-CodexConfig -ConfigPath $codexPath -CommandPath $nodeExe -CommandArgs $mcpArgs
        $installedSkills = Install-SkillLinks

        [pscustomobject]@{
            status = 'Configured'
            nodeExe = $nodeExe
            serverJs = $ServerJs
            configuredMcpFiles = ($jsonTargets | ForEach-Object { $_.Path }) + @($codexPath)
            installedSkills = $installedSkills
        } | ConvertTo-Json -Depth 5
        exit 0
    }
}
