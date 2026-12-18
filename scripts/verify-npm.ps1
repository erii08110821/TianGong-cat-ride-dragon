param([ValidateSet('build', 'test', 'build:release')][string]$Operation)
$env:PATH = "C:\Program Files\Git\cmd;$env:PATH"
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
switch ($Operation) {
    'build'         { & 'C:\Program Files\nodejs\npm.cmd' run build }
    'test'          { & 'C:\Program Files\nodejs\npm.cmd' test }
    'build:release' { & 'C:\Program Files\nodejs\npm.cmd' run build:release }
    default         { throw 'Unsupported operation' }
}
exit $LASTEXITCODE
