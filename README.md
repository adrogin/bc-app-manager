# BC Extension Manager

Manage Business Central apps across SaaS, OnPrem and local container environments from VS Code: see what is installed, how apps depend on each other, and install, uninstall, publish or unpublish without removing a dependent app by surprise.

## Features

- **Environments view**: SaaS, OnPrem and container environments, their apps grouped into one folder per publisher (Microsoft last and collapsed), and per-app *Depends on* / *Used by* folders.
- **Dependency graph**: Mermaid diagram in a webview. Click an app to focus on it, right-click for actions, scroll to zoom, drag to pan. A new view (focus, Show all) is fitted into the window; **Fit** does it again. Right-click an app and choose **Collapse *Publisher* apps** to fold that publisher's apps into one box; right-click or click the box to expand it again.
- **Impact-checked removals**: uninstall and unpublish first compute every dependent app, highlight them in the graph, and list them in execution order before asking for confirmation. Removing data, or anything in an environment tagged `prod`, also requires typing the environment name.
- **Publish**: pick a `.app` file (or right-click one in the Explorer). Its manifest is checked against what the environment has.
- **Dry run**: `bcExtMgr.dryRun` builds, highlights and logs plans without executing them.

## How it talks to Business Central

| | SaaS | OnPrem |
| --- | --- | --- |
| List apps | Admin Center API `GET …/apps` (installed apps only) | Automation API `extensions` |
| Install / uninstall | Admin Center API `…/apps/{id}/install`, `…/uninstall` | Automation API `Microsoft.NAV.install` / `uninstall` / `uninstallAndDeleteExtensionData` |
| Dependents check | Admin Center API `uninstallRequirements`, merged with the graph | Graph only |
| Publish | Admin Center API `…/apps/pteInstall` (API v2.29+) | Developer endpoint `dev/apps` (dev scope) |
| Unpublish | Not available | Automation API `Microsoft.NAV.unpublish` (BC 25.4+) |
| Dependencies | Symbol packages from the dev endpoint (`dev/packages`) for every app, Microsoft's included, cached per app version (the first refresh of a new BC version downloads all of them) | Same |

SaaS and OnPrem environments use no PowerShell, and nothing is installed in any environment.

> **Containers configured as OnPrem:** Microsoft's `_Exclude_APIV2_` extension must be installed in the target container. Without it the Automation API is not available, so apps cannot be listed, installed, uninstalled or unpublished. Do not uninstall it from this extension either; to prevent that, add its app id to `bcExtMgr.protectedApps`. Environments of kind `container` (below) do not need it.

### Local containers

An environment of kind `container` is managed with the [BcContainerHelper](https://github.com/microsoft/navcontainerhelper) PowerShell module instead of web services:

```json
{ "id": "bc29", "name": "BC29", "kind": "container", "containerName": "bc29-dev", "tenant": "default" }
```

It needs only the container name: no Business Central user, ports or API extension. Dependencies come with the app list, so no symbol packages are downloaded.

| Operation | BcContainerHelper command |
| --- | --- |
| List apps and dependencies | `Get-BcContainerAppInfo` |
| Install | `Sync-BcContainerApp`, then `Install-BcContainerApp`, or `Start-BcContainerAppDataUpgrade` when data of an older version exists |
| Uninstall | `UnInstall-BcContainerApp` (to delete data: with `-doNotSaveData`, then `Sync-BcContainerApp -Mode Clean` to remove the emptied tables) |
| Unpublish | `UnPublish-BcContainerApp` |
| Publish | `Publish-BcContainerApp` in tenant scope, without signature check, then synchronized and installed or upgraded |

- **Requirements:** Windows, Docker with the container running on the same machine, BcContainerHelper installed for Windows PowerShell 5.1, and permission to use Docker (the `docker-users` group or administrator).
- **Speed:** the first refresh starts PowerShell, imports the module and opens a session, which can take 15 seconds or more. PowerShell then keeps running until it has been idle for ten minutes. BC 27 and 28 are slower because the module does not use sessions for them.
- **Publishing and F5:** an app published here is in tenant scope; publishing it from VS Code (dev scope) afterwards may be refused until it is unpublished.
- **Telemetry:** BcContainerHelper sends usage data to Microsoft unless its own configuration turns that off. This extension does not change the module's configuration.

## Getting started

1. Open the **BC Extension Manager** view in the activity bar and choose **Add Environment**, or run **BC: Initialize Configuration** from the Command Palette. Like AL's *Go!*, it asks *Select server*: **Microsoft cloud sandbox** (SaaS), **Your own server** (OnPrem) or **Local container**. It adds one sample environment of that kind to user or workspace settings, writes the main settings at their defaults where they are not set yet, and opens `settings.json` with the new entry's name selected. Run it again to add another environment; existing entries and settings are never changed. Replace the sample values marked *edit me*.
   Environments from user and workspace settings are shown together (workspace entries first; in an untrusted workspace only user entries). **Edit Environments in Settings** opens the file that defines them, asks which one when both do, and from an environment's context menu jumps to that environment's entry. **Delete Environment** (trash button on the environment, or its context menu) asks first, then removes its settings entry, stored secrets and cached snapshot; nothing changes in Business Central.
2. SaaS: sign in with your Microsoft account in VS Code, or use client credentials (an Entra app registered in Business Central). Containers need no sign-in. OnPrem: NavUserPassword, or Windows with `DOMAIN\user` and password (NTLMv2; the server instance must use `ClientServicesCredentialType = Windows`).
3. Secrets are stored through a credential provider (default: VS Code Secret Storage), never in settings. Use **BC: Set Credential** to change them.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `bcExtMgr.environments` | `[]` | Environment configs (no secrets) |
| `bcExtMgr.defaultCredentialProvider` | `vscode-secret-storage` | Also available: `environment-variables` (`BCEM_<ENVID>_<KIND>`) |
| `bcExtMgr.dependencyResolvers` | `["symbolManifest"]` | Resolver order |
| `bcExtMgr.graph.layoutEngine` / `bcExtMgr.graph.canvas` | `mermaid` / `vscode-webview` | Pluggable graph rendering |
| `bcExtMgr.protectedApps` | `[]` | App ids or publishers never removed; add `"Microsoft"` to protect all Microsoft apps |
| `bcExtMgr.maxSnapshotAgeMinutes` | `5` | Refresh before planning if older |
| `bcExtMgr.autoRefreshMinutes` | `0` | Background refresh (0 = off) |
| `bcExtMgr.dryRun` | `false` | Plan and highlight only |
| `bcExtMgr.requestTimeoutSeconds` | `60` | Read requests give up when the server does not start answering, or pauses mid-response, for this long (5–300; 0 = Node's 5 minutes). For containers, a listing may take three times this long in total. Install, uninstall and publish are not limited |
| `bcExtMgr.timeoutBackoffMinutes` | `5` | After a refresh times out, automatic refreshes of that environment pause for this long, doubling per further timeout up to an hour (0 = off). Manual Refresh always runs |
| `bcExtMgr.saas.adminApiVersion` | `v2.29` | Admin Center API version |
| `bcExtMgr.concurrency` | `4` | Parallel requests per environment |

## When a server does not answer

A Business Central server that is overloaded or blocked keeps working on a request even after the client gave up, and every retry adds another stuck request (the event log then shows thread pool starvation and throttled OData requests). So a timed-out refresh pauses automatic refreshes of that environment: the Environments view shows *timed out · paused until …*, and the log has the request, how long it waited and what arrived. Use **Refresh** to try again right away.

## Extending

`activate()` returns an API (`src/api.ts`) to register credential providers, auth strategies, backends, dependency resolvers, graph layout engines and graph canvases:

```ts
const api = vscode.extensions.getExtension('bc-extension-manager.bc-extension-manager')!.exports;
context.subscriptions.push(api.registerCredentialProvider(new MyVaultProvider()));
```

## Not supported yet

- OnPrem Entra ID authentication; a strategy can be added through the API.
- Windows single sign-on as the logged-on user (Kerberos/SSPI). Windows sign-in works with an explicit user name and password only.
- Self-signed certificates on OnPrem servers.
- Unpublishing on SaaS (the Admin Center API has no such operation).

## Development

```powershell
npm install
npm test
```

Press F5 in VS Code with this folder open to start an Extension Development Host. `npm run package` builds a `.vsix`.

The code follows the design doc: `src/domain` (model, graph, planner: no `vscode` dependency, unit-tested), `src/providers` (credentials, auth), `src/backends` (SaaS, OnPrem, container), `src/powershell` with `powershell/containerHost.ps1` (the BcContainerHelper process), `src/resolvers`, `src/services`, `src/graph` (layout engines, canvas, presenter), `src/ui`.
