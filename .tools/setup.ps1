#Requires -Version 5.1
<#
.SYNOPSIS
    .tools/ 내부에 포터블 Node.js 런타임과 프로젝트 의존성(node_modules)을 독립적으로 설치한다.
.DESCRIPTION
    외부 보조 폴더(.tools/.build 등)나 시스템 전역 Node.js에 의존하지 않으며,
    프로젝트 루트에 node_modules 폴더나 정션을 만들지 않고 모든 런타임·캐시·패키지를 .tools/ 안에만 둔다.
.PARAMETER NodeMajor
    설치할 Node.js 메이저 버전 (기본값: 24)
.PARAMETER ForceInstall
    이미 설치되어 있어도 런타임과 의존성을 다시 설치한다.
#>
[CmdletBinding()]
param(
    [int]$NodeMajor = 24,
    [switch]$ForceInstall
)

$ErrorActionPreference = 'Stop'

$ToolsDir = $PSScriptRoot
$ProjectDir = Split-Path -Parent $ToolsDir
$NodeRoot = Join-Path $ToolsDir 'nodejs'
$NodeDir = Join-Path $NodeRoot 'node'
$NodeExe = Join-Path $NodeDir 'node.exe'
$NpmCli = Join-Path $NodeDir 'node_modules\npm\bin\npm-cli.js'
$ModulesDir = Join-Path $ToolsDir 'node_modules'

function Install-PortableNode([int]$Major) {
    <# nodejs.org 공식 배포판에서 지정한 메이저 버전의 최신 win-x64 zip을 받아 .tools/nodejs/node에 배치한다. #>
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Write-Host "[setup] Node.js v$Major 최신 배포 목록을 조회합니다..." -ForegroundColor Cyan
    $index = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -UseBasicParsing
    $release = $index | Where-Object {
        $_.version -match "^v$Major\." -and ($_.files -contains 'win-x64-zip')
    } | Select-Object -First 1
    if (-not $release) {
        throw "Node.js v$Major (win-x64-zip) 배포판을 찾지 못했습니다."
    }

    $ver = $release.version
    $zipName = "node-$ver-win-x64.zip"
    $zipUrl = "https://nodejs.org/dist/$ver/$zipName"
    $tmpDir = Join-Path $ToolsDir '_tmp'
    $zipPath = Join-Path $tmpDir $zipName
    $extractDir = Join-Path $tmpDir 'extract'

    if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force }
    New-Item -ItemType Directory -Path $extractDir -Force | Out-Null
    try {
        Write-Host "[setup] 다운로드 중: $zipUrl" -ForegroundColor Cyan
        Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing

        Write-Host '[setup] 압축 해제 중...' -ForegroundColor Cyan
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $extractDir)

        $extractedRoot = Join-Path $extractDir "node-$ver-win-x64"
        if (-not (Test-Path -LiteralPath (Join-Path $extractedRoot 'node.exe'))) {
            throw "압축 해제된 Node.js 디렉터리가 올바르지 않습니다: $extractedRoot"
        }

        New-Item -ItemType Directory -Path $NodeRoot -Force | Out-Null
        if (Test-Path -LiteralPath $NodeDir) { Remove-Item -LiteralPath $NodeDir -Recurse -Force }
        Move-Item -LiteralPath $extractedRoot -Destination $NodeDir
        Write-Host "[setup] 포터블 Node.js $ver 설치 완료: $NodeDir" -ForegroundColor Green
    } finally {
        if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

function Invoke-PortableNpmInstall {
    <# 모든 npm 캐시와 설치 산출물을 .tools/ 아래에 격리해 의존성을 설치한다. #>
    $env:Path = "$NodeDir;$env:Path"
    $env:npm_config_cache = Join-Path $NodeRoot 'npm-cache'
    $env:npm_config_prefix = Join-Path $NodeRoot 'npm-global'
    $env:npm_config_userconfig = Join-Path $NodeRoot 'npmrc'
    $env:COREPACK_HOME = Join-Path $NodeRoot 'corepack'
    $env:npm_config_update_notifier = 'false'

    $tmpPkg = Join-Path $ToolsDir 'package.json'
    $tmpLock = Join-Path $ToolsDir 'package-lock.json'
    $rootPkg = Join-Path $ProjectDir 'package.json'
    $rootLock = Join-Path $ProjectDir 'package-lock.json'

    Copy-Item -LiteralPath $rootPkg -Destination $tmpPkg -Force
    if (Test-Path -LiteralPath $rootLock) {
        Copy-Item -LiteralPath $rootLock -Destination $tmpLock -Force
    }
    try {
        Write-Host '[setup] 포터블 npm 의존성을 .tools/node_modules에 설치합니다...' -ForegroundColor Cyan
        & $NodeExe $NpmCli --prefix $ToolsDir install --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) {
            throw "npm install 실패 (종료 코드: $LASTEXITCODE)"
        }
        if (Test-Path -LiteralPath $tmpLock) {
            Copy-Item -LiteralPath $tmpLock -Destination $rootLock -Force
        }
    } finally {
        Remove-Item -LiteralPath $tmpPkg, $tmpLock -Force -ErrorAction SilentlyContinue
    }
}

# 1. 포터블 Node.js 준비
if ($ForceInstall -or -not (Test-Path -LiteralPath $NodeExe)) {
    Install-PortableNode -Major $NodeMajor
} else {
    Write-Host "[setup] 포터블 Node.js 확인 완료: $NodeExe" -ForegroundColor DarkGray
}

# 2. 포터블 의존성 설치 (루트에는 node_modules를 생성하지 않음)
if ($ForceInstall -or -not (Test-Path -LiteralPath (Join-Path $ModulesDir '.bin'))) {
    Invoke-PortableNpmInstall
} else {
    Write-Host "[setup] 포터블 의존성 확인 완료: $ModulesDir" -ForegroundColor DarkGray
}

Write-Host '[setup] .tools 포터블 환경 준비 완료 (루트 node_modules 미생성).' -ForegroundColor Green
