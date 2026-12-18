# Long-running host for BcContainerHelper, started by the BC Extension Manager (src/powershell/host.ts).
#
# Reads one request per line from stdin and answers each with one marked line on stdout:
#   request:  base64(UTF-8 JSON { id, command, args })
#   response: "@@BCEM@@" + base64(UTF-8 JSON { id, ok, result | error { code, message } })
# Everything else on stdout is output of the module and goes to the extension's log.
# Only the commands listed in $commands can run, and request values are only ever passed as
# parameters, never evaluated. The host ends when stdin closes. Keep this file ASCII-only.
param(
    # Module to import; tests pass the path of a fake one.
    [string] $ModuleName = 'BcContainerHelper'
)

$global:ErrorActionPreference = 'Stop'
$global:ProgressPreference = 'SilentlyContinue'
$marker = '@@BCEM@@'
$utf8 = New-Object System.Text.UTF8Encoding $false
try { [Console]::OutputEncoding = $utf8 } catch { }
$script:moduleReady = $false

function New-HostError([string] $code, [string] $message) {
    $e = New-Object System.Exception $message
    $e.Data['code'] = $code
    return $e
}

function Assert-Container([string] $name) {
    if ($name -notmatch '^[a-zA-Z0-9][a-zA-Z0-9_.-]*$') {
        throw (New-HostError 'badRequest' "'$name' is not a valid container name.")
    }
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
        throw (New-HostError 'dockerMissing' 'Docker was not found. Install Docker and make sure docker.exe is on the PATH.')
    }
    # Native stderr must not become a terminating error here; the exit code decides.
    $ErrorActionPreference = 'Continue'
    $out = @(docker container inspect $name 2>&1)
    $code = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    $stderr = (@($out | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] } | ForEach-Object { $_.Exception.Message }) -join ' ').Trim()
    if ($code -ne 0) {
        if ($stderr -match 'No such container') {
            throw (New-HostError 'containerNotFound' "Container '$name' does not exist.")
        }
        if ($stderr -match 'denied') {
            throw (New-HostError 'dockerAccess' "No permission to use Docker. Add your Windows account to the 'docker-users' group, or run VS Code as administrator. ($stderr)")
        }
        throw (New-HostError 'dockerDown' "Docker does not answer. Is it running, and switched to Windows containers? ($stderr)")
    }
    $json = @($out | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] }) -join "`n"
    $info = @(ConvertFrom-Json $json)[0]
    if ("$($info.Config.Labels.maintainer)" -ne 'Dynamics SMB') {
        throw (New-HostError 'notBcContainer' "Container '$name' is not a Business Central container.")
    }
    if ("$($info.State.Status)" -ne 'running') {
        throw (New-HostError 'containerStopped' "Container '$name' is not running (state: $($info.State.Status)). Start it and refresh.")
    }
    return $info
}

function Import-Helper {
    if ($script:moduleReady) { return }
    if (-not (Test-Path $ModuleName) -and -not (Get-Module -ListAvailable -Name $ModuleName)) {
        throw (New-HostError 'moduleMissing' 'The PowerShell module BcContainerHelper is not installed for Windows PowerShell. Run in Windows PowerShell: Install-Module BcContainerHelper')
    }
    Import-Module $ModuleName -DisableNameChecking -Global | Out-Null
    $script:moduleReady = $true
}

function ConvertTo-AppDto($app) {
    $deps = $null
    if ($app.PSObject.Properties['Dependencies']) {
        $deps = @($app.Dependencies | Where-Object { $_ -and $_.AppId } | ForEach-Object {
            @{ id = "$($_.AppId)"; name = "$($_.Name)"; publisher = "$($_.Publisher)"; minVersion = "$($_.MinVersion)" }
        })
    }
    return @{
        id           = "$($app.AppId)"
        packageId    = "$($app.PackageId)"
        name         = "$($app.Name)"
        publisher    = "$($app.Publisher)"
        version      = "$($app.Version)"
        scope        = "$($app.Scope)"
        isInstalled  = ("$($app.IsInstalled)" -eq 'True')
        # Version of the app's stored data. NeedsUpgrade is not used: it stays False for a newer
        # version that is published but not installed.
        dataVersion  = "$($app.ExtensionDataVersion)"
        dependencies = $deps
    }
}

$commands = @{
    ping = {
        param($a)
        $info = Assert-Container $a.container
        Import-Helper
        @{
            version       = "$($info.Config.Labels.version)"
            moduleVersion = "$((Get-Command Get-BcContainerAppInfo).Version)"
        }
    }
    list = {
        param($a)
        Assert-Container $a.container | Out-Null
        Import-Helper
        $p = @{ containerName = $a.container; tenant = $a.tenant; tenantSpecificProperties = $true }
        if ((Get-Command Get-BcContainerAppInfo).Parameters.ContainsKey('useNewFormat')) {
            # Dependencies then survive serialization also where the module uses docker exec (BC 27 and 28).
            $p.useNewFormat = $true
        }
        $apps = @(Get-BcContainerAppInfo @p | Where-Object { $_ -and $_.AppId } | ForEach-Object { ConvertTo-AppDto $_ })
        @{ apps = $apps }
    }
    install = {
        param($a)
        Assert-Container $a.container | Out-Null
        Import-Helper
        $app = @{ containerName = $a.container; tenant = $a.tenant; appName = $a.name; appVersion = $a.version }
        # An app that is published but was never installed has no tables yet.
        Sync-BcContainerApp @app -appPublisher $a.publisher | Out-Null
        if ($a.upgrade) {
            Start-BcContainerAppDataUpgrade @app | Out-Null
        }
        else {
            Install-BcContainerApp @app -appPublisher $a.publisher | Out-Null
        }
    }
    uninstall = {
        param($a)
        Assert-Container $a.container | Out-Null
        Import-Helper
        # Without -Force: Business Central refuses when installed apps still depend on this one.
        UnInstall-BcContainerApp -containerName $a.container -tenant $a.tenant -name $a.name -publisher $a.publisher -version $a.version -doNotSaveData:([bool] $a.deleteData) | Out-Null
        if ($a.deleteData) {
            # The emptied tables would otherwise stay and block publishing an older version. A separate
            # call because the module's -doNotSaveSchema needs -Force, which also removes dependents.
            Sync-BcContainerApp -containerName $a.container -tenant $a.tenant -appName $a.name -appPublisher $a.publisher -appVersion $a.version -Mode Clean -Force | Out-Null
        }
    }
    unpublish = {
        param($a)
        Assert-Container $a.container | Out-Null
        Import-Helper
        UnPublish-BcContainerApp -containerName $a.container -tenant $a.tenant -name $a.name -publisher $a.publisher -version $a.version | Out-Null
    }
    publish = {
        param($a)
        Assert-Container $a.container | Out-Null
        Import-Helper
        Publish-BcContainerApp -containerName $a.container -tenant $a.tenant -appFile $a.file -scope Tenant -skipVerification -sync -install -upgrade | Out-Null
    }
}

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if (-not $line.Trim()) { continue }
    $reply = @{ id = 0; ok = $false }
    try {
        $request = ConvertFrom-Json $utf8.GetString([Convert]::FromBase64String($line.Trim()))
        $reply.id = $request.id
        $command = $commands["$($request.command)"]
        if (-not $command) {
            throw (New-HostError 'badRequest' "Unknown command '$($request.command)'.")
        }
        $reply.result = & $command $request.args
        $reply.ok = $true
    }
    catch {
        $errorCode = "$($_.Exception.Data['code'])"
        if (-not $errorCode) { $errorCode = 'failed' }
        $reply.error = @{ code = $errorCode; message = "$($_.Exception.Message)" }
    }
    $text = ConvertTo-Json $reply -Depth 8 -Compress
    # The leading newline ends a line the module may have left open (Write-Host -NoNewline).
    [Console]::Out.WriteLine("`n$marker" + [Convert]::ToBase64String($utf8.GetBytes($text)))
    [Console]::Out.Flush()
}
