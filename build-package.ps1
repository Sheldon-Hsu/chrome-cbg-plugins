# build-package.ps1
# 一键生成 Chrome 扩展安装包：读取 manifest.json 的 version，打包到 ../cbg-calculator-version/cbg-calcuator-<version>.zip
# 用法（在仓库根目录）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File build-package.ps1
# 也可以直接双击 build-package.cmd

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $root) { $root = (Get-Location).Path }

# 要打进安装包的目录（递归）和文件（顶层）
$includeDirs  = @('_locales', 'data', 'icons')
$includeFiles = @('background.js', 'batch.html', 'batch.js', 'index.html', 'index.js', 'manifest.json', 'sidebar.html', 'sidebar.js')
# 打包时忽略的系统临时文件
$excludeNames = @('.DS_Store', 'Thumbs.db', 'desktop.ini')

function Fail([string]$msg) {
    Write-Host ""
    Write-Host "[错误] $msg" -ForegroundColor Red
    exit 1
}

$manifestPath = Join-Path $root 'manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { Fail '找不到 manifest.json' }

try {
    $manifestText = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8)
    $manifest = $manifestText | ConvertFrom-Json
} catch {
    Fail ("manifest.json 解析失败: " + $_.Exception.Message)
}

$version = [string]$manifest.version
if ([string]::IsNullOrWhiteSpace($version)) { Fail 'manifest.json 中没有 version 字段' }
$version = $version.Trim()
if ($version -match '[<>:"/\\|?*]') { Fail "version 含有不能用于文件名的字符: $version" }

foreach ($d in $includeDirs) {
    if (-not (Test-Path -LiteralPath (Join-Path $root $d) -PathType Container)) { Fail "缺少目录: $d" }
}
foreach ($f in $includeFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path $root $f) -PathType Leaf)) { Fail "缺少文件: $f" }
}

$outDir = Join-Path $root '../cbg-calculator-version'
if (-not (Test-Path -LiteralPath $outDir -PathType Container)) {
    New-Item -ItemType Directory -Path $outDir | Out-Null
}
$zipName = "cbg-calcuator-$version.zip"
$zipPath = Join-Path $outDir $zipName
if (Test-Path -LiteralPath $zipPath) {
    Remove-Item -LiteralPath $zipPath -Force
}

# 先复制到临时目录再压缩，保证 zip 根目录就是扩展根目录，且只包含白名单内容
$stage = Join-Path ([System.IO.Path]::GetTempPath()) ("cbg-package-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null

try {
    foreach ($d in $includeDirs) {
        Copy-Item -LiteralPath (Join-Path $root $d) -Destination (Join-Path $stage $d) -Recurse -Force
    }
    foreach ($f in $includeFiles) {
        Copy-Item -LiteralPath (Join-Path $root $f) -Destination (Join-Path $stage $f) -Force
    }
    Get-ChildItem -LiteralPath $stage -Recurse -File -Force |
        Where-Object { $excludeNames -contains $_.Name } |
        Remove-Item -Force -ErrorAction SilentlyContinue

    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::CreateFromDirectory(
        $stage,
        $zipPath,
        [System.IO.Compression.CompressionLevel]::Optimal,
        $false
    )

    # 校验：根目录必须有 manifest.json 和所有指定文件
    $verify = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
    try {
        $names = @($verify.Entries | ForEach-Object { $_.FullName })
        $missing = @($includeFiles | Where-Object { $names -notcontains $_ })
        if ($missing.Count -gt 0) {
            throw ("压缩包缺少文件: " + ($missing -join ', '))
        }
    } finally {
        $verify.Dispose()
    }

    $size = (Get-Item -LiteralPath $zipPath).Length
    Write-Host ""
    Write-Host "[成功] 已生成安装包" -ForegroundColor Green
    Write-Host ("路径: " + $zipPath)
    Write-Host ("版本: {0}    压缩包条目数: {1}    大小: {2:N0} 字节" -f $version, $names.Count, $size)
} catch {
    if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue }
    Fail ("打包失败: " + $_.Exception.Message)
} finally {
    if (Test-Path -LiteralPath $stage) {
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    }
}
