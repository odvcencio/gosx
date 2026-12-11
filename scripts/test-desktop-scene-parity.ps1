param(
    [string] $OutputDirectory = (Join-Path ([System.IO.Path]::GetTempPath()) 'gosx-scene-parity'),
    [string] $LoaderPath,
    [string] $PrebuiltDirectory,
    [string] $RuntimeRoot,
    [switch] $MeasureOnly,
    [string] $RepositoryRoot = (Join-Path $PSScriptRoot '..')
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = (Resolve-Path -LiteralPath $RepositoryRoot).ProviderPath
$bin = New-Item -ItemType Directory -Path (Join-Path $OutputDirectory 'bin') -Force
$captures = Join-Path $OutputDirectory 'captures'
$env:GOWORK = 'off'

function Invoke-Checked([string] $Program, [string[]] $Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Program exited with code $LASTEXITCODE"
    }
}

$profiles = @('scene-d3d12.exe', 'scene-webview2.exe', 'scene-compare.exe')
if ($PrebuiltDirectory) {
    foreach ($profile in $profiles) {
        Copy-Item -LiteralPath (Join-Path $PrebuiltDirectory $profile) -Destination $bin.FullName -Force
    }
} else {
    $env:GOOS = 'windows'
    $env:GOARCH = 'amd64'
    $env:CGO_ENABLED = '0'
    Push-Location (Join-Path $root 'examples/native-webgpu')
    try {
        Invoke-Checked go @('build', '-o', (Join-Path $bin.FullName $profiles[0]), '.')
        Invoke-Checked go @('build', '-tags', 'scene_webview', '-o', (Join-Path $bin.FullName $profiles[1]), '.')
        Invoke-Checked go @('build', '-o', (Join-Path $bin.FullName $profiles[2]), './cmd/compare')
    } finally {
        Pop-Location
    }
}

if (-not $RuntimeRoot) {
    $RuntimeRoot = Join-Path $OutputDirectory 'runtime'
    $runtimeBuild = New-Item -ItemType Directory -Path (Join-Path $RuntimeRoot 'build') -Force
    Push-Location $root
    try {
        Invoke-Checked go @('run', '-tags', 'grammar_subset grammar_subset_typescript',
                            './cmd/buildbootstrap', '-check', '-emit', $runtimeBuild.FullName)
    } finally {
        Pop-Location
    }
}
$runtime = (Resolve-Path -LiteralPath $RuntimeRoot).ProviderPath

# Same pinned x64 SDK loader as test-desktop-windows-smoke.sh.
$loaderSHA = 'c66e4a92fdc7a216118e43b7a5024ea2200e8c43f9310bf20d96a0084f82c5bc'
$loader = Join-Path $bin.FullName 'WebView2Loader.dll'
if ($LoaderPath) {
    Copy-Item -LiteralPath $LoaderPath -Destination $loader -Force
} else {
    $version = '1.0.4191.47'
    $sdk = Join-Path $bin.FullName "webview2-$version.zip"
    $sdkSHA = 'f492bbf547d0da329553b6727435b677579b1e9f91cc9e4a1ad029366d5f23d0'
    Invoke-WebRequest -UseBasicParsing -Uri "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/microsoft.web.webview2.$version.nupkg" -OutFile $sdk
    if ((Get-FileHash -LiteralPath $sdk -Algorithm SHA256).Hash -ne $sdkSHA) {
        throw 'The WebView2 SDK checksum did not match the pinned value.'
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [System.IO.Compression.ZipFile]::OpenRead($sdk)
    try {
        $entry = $archive.GetEntry('build/native/x64/WebView2Loader.dll')
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $loader, $true)
    } finally {
        $archive.Dispose()
    }
}
if ((Get-FileHash -LiteralPath $loader -Algorithm SHA256).Hash -ne $loaderSHA) {
    throw 'The WebView2 x64 loader checksum did not match the pinned value.'
}

$compare = Join-Path $bin.FullName 'scene-compare.exe'
$common = @('-d3d12', (Join-Path $bin.FullName $profiles[0]),
            '-webview2', (Join-Path $bin.FullName $profiles[1]),
            '-root', $runtime, '-out', $captures, '-repeat', '2', '-tolerance', '2')

# Always check repeatability and retain both sets of evidence. The numeric
# budgets can be enabled after recording a baseline on the CI adapter.
$basicBudget = @()
$texturedBudget = @()
if (-not $MeasureOnly) {
    $basicBudget = @('-max-changed', '20', '-max-mean', '0.15')
    $texturedBudget = @('-max-changed', '14500', '-max-mean', '1.10',
                        '-min-shadow-changed', '6000', '-max-shadow-disagreement', '500')
}
& $compare @common -fixture basic @basicBudget
$basicExit = $LASTEXITCODE
& $compare @common -fixture textured -shadow-control @texturedBudget
$texturedExit = $LASTEXITCODE
if ($basicExit -ne 0 -or $texturedExit -ne 0) {
    throw "Scene3D parity failed (basic $basicExit, textured $texturedExit)."
}
