# Stands in for BcContainerHelper and docker in test/containerHost.test.ts. ASCII only.

function Write-Call([string] $name, $bound) {
    # Goes to stdout like the real module's output; the test reads it from the log.
    Write-Host "CALL $name $(ConvertTo-Json $bound -Compress)"
}

function Get-BcContainerAppInfo {
    param([string] $containerName, [string] $tenant, [switch] $tenantSpecificProperties, [switch] $useNewFormat)
    Write-Host -NoNewline 'an unfinished line'
    if ($tenant -eq 'slow') { Start-Sleep -Seconds 60 }
    if ($tenant -eq 'exit') { [Environment]::Exit(3) }
    $name = "Caf$([char]0xE9) App"
    [PSCustomObject]@{
        AppId = [guid]'11111111-1111-1111-1111-111111111111'; Name = $name; Publisher = 'Contoso'; Version = [version]'1.2.3.4'
        Scope = 'Tenant'; IsInstalled = $true; ExtensionDataVersion = [version]'1.2.3.0'
        Dependencies = @([PSCustomObject]@{ AppId = [guid]'22222222-2222-2222-2222-222222222222'; Name = 'Base'; Publisher = 'Microsoft'; MinVersion = [version]'29.0.0.0' })
    }
    [PSCustomObject]@{ AppId = [guid]'22222222-2222-2222-2222-222222222222'; Name = 'Base'; Publisher = 'Microsoft'; Version = [version]'29.0.1.0'; Scope = 'Global'; Dependencies = @() }
    [PSCustomObject]@{ AppId = [guid]'33333333-3333-3333-3333-333333333333'; Name = 'No data'; Publisher = 'Contoso'; Version = [version]'1.0.0.0'; Scope = 'Global' }
}

function Sync-BcContainerApp { param($containerName, $tenant, $appName, $appPublisher, $appVersion, $Mode, [switch] $Force) Write-Call "Sync$Mode" $PSBoundParameters }
function Install-BcContainerApp { param($containerName, $tenant, $appName, $appPublisher, $appVersion) Write-Call 'Install' $PSBoundParameters }
function Start-BcContainerAppDataUpgrade { param($containerName, $tenant, $appName, $appVersion) Write-Call 'Upgrade' $PSBoundParameters }
function UnInstall-BcContainerApp {
    param($containerName, $tenant, $name, $publisher, $version, [switch] $doNotSaveData, [switch] $Force)
    if ($name -eq 'Blocked') { throw 'Other apps depend on Blocked.' }
    Write-Call 'Uninstall' @{ name = $name; publisher = $publisher; version = $version; deleteData = [bool] $doNotSaveData; force = [bool] $Force }
}
function UnPublish-BcContainerApp { param($containerName, $tenant, $name, $publisher, $version, [switch] $force) Write-Call 'Unpublish' $PSBoundParameters }
function Publish-BcContainerApp {
    param($containerName, $tenant, $appFile, $scope, [switch] $skipVerification, [switch] $sync, [switch] $install, [switch] $upgrade)
    Write-Call 'Publish' @{ file = $appFile; exists = (Test-Path $appFile); scope = $scope; upgrade = [bool] $upgrade }
}
Export-ModuleMember -Function *
