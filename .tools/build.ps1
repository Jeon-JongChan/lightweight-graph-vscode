#Requires -Version 5.1
<#
.SYNOPSIS
    .tools/ 포터블 환경으로 단독 빌드하며, 빌드 중·후에도 프로젝트 루트에 dist·node_modules·vsix를 일절 생성하지 않는다.
.DESCRIPTION
    외부 보조 폴더(.tools/.build 등) 없이 .tools/setup.ps1, .tools/nodejs, .tools/node_modules만으로 동작한다.
    모든 번들·컴파일·스테이징·VSIX 산출물은 .tools/.out/ 및 .tools/_stage/ 내부에서만 생성된다.
.PARAMETER Task
    실행할 작업: 'package'(기본, VSIX 생성), 'bundle'(번들 -> .tools/.out/dist), 'compile'(TS -> .tools/.out/tsc), 'lint'(ESLint)
.PARAMETER Clean
    빌드 전 .tools/.out 및 .tools/_stage를 정리한다.
#>
[CmdletBinding()]
param(
    [ValidateSet('package', 'bundle', 'compile', 'lint')]
    [string]$Task = 'package',
    [switch]$Clean
)

$ErrorActionPreference = 'Stop'

$ToolsDir = $PSScriptRoot
$ProjectDir = Split-Path -Parent $ToolsDir
$NodeRoot = Join-Path $ToolsDir 'nodejs'
$NodeDir = Join-Path $NodeRoot 'node'
$NodeExe = Join-Path $NodeDir 'node.exe'
$ModulesDir = Join-Path $ToolsDir 'node_modules'
$OutDir = Join-Path $ToolsDir '.out'
$StageDir = Join-Path $ToolsDir '_stage'

# 1. 포터블 런타임·의존성 자동 준비
if (-not (Test-Path -LiteralPath $NodeExe) -or -not (Test-Path -LiteralPath (Join-Path $ModulesDir '.bin'))) {
    & (Join-Path $ToolsDir 'setup.ps1')
}

# 2. 루트 node_modules 없이 .tools/node_modules만 참조하도록 환경변수 격리
$env:Path = "$NodeDir;$env:Path"
$env:NODE_PATH = $ModulesDir
$env:NODE_MODULES_DIR = $ModulesDir
$env:npm_config_cache = Join-Path $NodeRoot 'npm-cache'
$env:npm_config_prefix = Join-Path $NodeRoot 'npm-global'
$env:npm_config_userconfig = Join-Path $NodeRoot 'npmrc'
$env:COREPACK_HOME = Join-Path $NodeRoot 'corepack'
$env:npm_config_update_notifier = 'false'

if ($Clean) {
    Write-Host '[build] .tools/.out 및 임시 스테이징을 정리합니다...' -ForegroundColor Yellow
    if (Test-Path -LiteralPath $OutDir) { Remove-Item -LiteralPath $OutDir -Recurse -Force }
    if (Test-Path -LiteralPath $StageDir) { Remove-Item -LiteralPath $StageDir -Recurse -Force }
}

Push-Location $ProjectDir
try {
    if ($Task -eq 'lint') {
        $eslintJs = Join-Path $ModulesDir 'eslint\bin\eslint.js'
        & $NodeExe $eslintJs 'src/**/*.ts'
        if ($LASTEXITCODE -ne 0) { throw "lint 실패 (종료 코드: $LASTEXITCODE)" }
        return
    }

    if ($Task -eq 'compile') {
        $tscJs = Join-Path $ModulesDir 'typescript\bin\tsc'
        $tscOut = Join-Path $OutDir 'tsc'
        $tscStage = Join-Path $ToolsDir '_stage_tsc'
        if (Test-Path -LiteralPath $tscStage) { Remove-Item -LiteralPath $tscStage -Recurse -Force }
        New-Item -ItemType Directory -Path $tscStage -Force | Out-Null
        try {
            # .tools/ 아래에 src를 스테이징하면 상위 디렉터리의 .tools/node_modules가 NodeNext exports까지 표준 해석된다.
            Copy-Item -LiteralPath (Join-Path $ProjectDir 'src') -Destination (Join-Path $tscStage 'src') -Recurse -Force
            $tmpTsConfig = Join-Path $tscStage 'tsconfig.json'
            $cfg = @{
                extends = '../../tsconfig.json'
                compilerOptions = @{
                    outDir = '../.out/tsc'
                    rootDir = 'src'
                }
                include = @('src/**/*')
            }
            [System.IO.File]::WriteAllText($tmpTsConfig, ($cfg | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
            & $NodeExe $tscJs -p $tmpTsConfig
            if ($LASTEXITCODE -ne 0) { throw "compile 실패 (종료 코드: $LASTEXITCODE)" }
            Write-Host "[build] TypeScript 컴파일 완료: $tscOut" -ForegroundColor Green
        } finally {
            if (Test-Path -LiteralPath $tscStage) { Remove-Item -LiteralPath $tscStage -Recurse -Force -ErrorAction SilentlyContinue }
        }
        return
    }

    if ($Task -eq 'bundle') {
        $bundleOut = Join-Path $OutDir 'dist'
        $env:DIST_DIR = $bundleOut
        & $NodeExe (Join-Path $ProjectDir 'esbuild.js') --production
        if ($LASTEXITCODE -ne 0) { throw "bundle 실패 (종료 코드: $LASTEXITCODE)" }
        Write-Host "[build] 프로덕션 번들 완료: $bundleOut" -ForegroundColor Green
        return
    }

    # package: .tools/_stage 안에 번들과 메타데이터를 모아 VSIX를 .tools/.out/에 직접 생성한다.
    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
    if (Test-Path -LiteralPath $StageDir) { Remove-Item -LiteralPath $StageDir -Recurse -Force }
    New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

    try {
        # 스테이징용 package.json에서 prepublish 중복 실행을 생략한다(이미 .tools/_stage/dist에 번들 생성).
        $pkgRaw = Get-Content -LiteralPath (Join-Path $ProjectDir 'package.json') -Raw
        $pkgObj = $pkgRaw | ConvertFrom-Json
        $vsixPath = Join-Path $OutDir "$($pkgObj.name)-$($pkgObj.version).vsix"
        if ($pkgObj.scripts -and ($pkgObj.scripts.PSObject.Properties.Name -contains 'vscode:prepublish')) {
            $pkgObj.scripts.PSObject.Properties.Remove('vscode:prepublish')
        }
        [System.IO.File]::WriteAllText(
            (Join-Path $StageDir 'package.json'),
            ($pkgObj | ConvertTo-Json -Depth 20),
            (New-Object System.Text.UTF8Encoding($false))
        )

        foreach ($meta in @('README.md', 'LICENSE', '.vscodeignore')) {
            $srcMeta = Join-Path $ProjectDir $meta
            if (Test-Path -LiteralPath $srcMeta) {
                Copy-Item -LiteralPath $srcMeta -Destination (Join-Path $StageDir $meta) -Force
            }
        }
        $srcRes = Join-Path $ProjectDir 'resources'
        if (Test-Path -LiteralPath $srcRes) {
            Copy-Item -LiteralPath $srcRes -Destination (Join-Path $StageDir 'resources') -Recurse -Force
        }

        Write-Host '[build] .tools/_stage/dist 프로덕션 번들링 중...' -ForegroundColor Cyan
        $env:DIST_DIR = Join-Path $StageDir 'dist'
        & $NodeExe (Join-Path $ProjectDir 'esbuild.js') --production
        if ($LASTEXITCODE -ne 0) { throw "bundle 실패 (종료 코드: $LASTEXITCODE)" }

        Write-Host "[build] VSIX 패키징 중 -> $vsixPath" -ForegroundColor Cyan
        $vsceJs = Join-Path $ModulesDir '@vscode\vsce\vsce'
        Push-Location $StageDir
        try {
            & $NodeExe $vsceJs package --no-dependencies --out $vsixPath
            if ($LASTEXITCODE -ne 0) { throw "vsce package 실패 (종료 코드: $LASTEXITCODE)" }
        } finally {
            Pop-Location
        }
    } finally {
        if (Test-Path -LiteralPath $StageDir) {
            Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    $item = Get-Item -LiteralPath $vsixPath
    Write-Host "[build] VSIX 생성 완료: $vsixPath ($([math]::Round($item.Length / 1KB, 2)) KB)" -ForegroundColor Green
}
finally {
    Pop-Location
}
