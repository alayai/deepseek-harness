# DSH cloud plugin upgrade plan

English | [中文](DSH_CLOUD_PLUGIN_UPGRADE_PLAN.zh.md)

Status: Approved architecture direction. Implementation is staged and has not started as a repository extraction.

This plan upgrades the current DSH cloud integration from a workspace package in the DSH monorepo to an independently released plugin. The service remains an independently deployed dsh-server. The DSH application keeps generic plugin loading, Remote transport, UI slots, and Desktop plugin lifecycle APIs.

## Table of Contents

- [Decision](#decision)
- [Current baseline](#current-baseline)
- [Target architecture](#target-architecture)
- [Scope](#scope)
- [Compatibility policy](#compatibility-policy)
- [Upgrade phases](#upgrade-phases)
- [Technical migration](#technical-migration)
- [Security and isolation](#security-and-isolation)
- [Upgrade and rollback](#upgrade-and-rollback)
- [Test matrix](#test-matrix)
- [Observability](#observability)
- [Risk register](#risk-register)
- [Release checklist](#release-checklist)
- [Acceptance evidence](#acceptance-evidence)
- [Related sources](#related-sources)

<a id="decision"></a>
## Decision

The DSH cloud integration will be released as `@deepseek-ai/dsh-cloud-plugin`. The current `@deepseek-ai/dsh-cloud-server` package remains as a compatibility alias for one release cycle. New installations use the plugin name. Existing installations can update through the alias before switching to the new package name.

The `@dsh/server` package remains a server deployment artifact. It owns Fastify routes, OIDC server configuration, PostgreSQL, RustFS, Sandbox Worker, private desktop services, migrations, the management console, and the server SDK. DSH does not load the server process or its infrastructure dependencies into the Desktop or Web runtime.

The plugin owns the DSH-side cloud experience. It contains the Host cloud service, OIDC client flow, token transport, local execution admission guard, Client panel, cloud conversation surface, Bot presentation, resource selectors, Desktop credential adapter, and protocol client.

The protocol becomes an independently versioned package named `@dsh/cloud-contracts`. It contains OpenAPI-derived types, request and response parsers, error codes, capability records, and the protocol version. Both dsh-server and the plugin consume the package at their declared compatible version.

The DSH core receives one generic Desktop plugin runtime. That runtime discovers an installed adapter, starts it during the Desktop Host lifecycle, forwards bounded IPC messages, and disposes it during shutdown or plugin unload. It contains no cloud-specific business rules.

<a id="current-baseline"></a>
## Current baseline

The cloud feature already has a plugin-shaped entry. `packages/cloud/server/src/index.ts` exports an `apply(ctx)` function, registers Host and Client contributions through Cordis, and mounts cloud UI through existing DSH slots. `packages/cloud/server/src/client` contains the resource panel, cloud conversation, Bot sidebar, model settings, task history, object browser, upload recovery, and session projections.

The current package is still compiled as a DSH workspace package. `apps/desktop/package.json`, `packages/bundle/web-app/package.json`, and `packages/api/remotes/package.json` use `workspace:*` dependencies. The Web bundle patch refers directly to the workspace package. Desktop Host code imports `DesktopCloudOwner` and `serveDesktopCloud` directly from the package. The Desktop vault implementation remains under `apps/desktop/src/cloud-vault.ts`.

The current cloud package also imports DSH package source through workspace TypeScript project references. This keeps source tests fast, but it couples plugin release timing to the DSH monorepo and prevents an external plugin from being validated against a clean installed DSH profile.

The current runtime behavior is the reference behavior for this upgrade. Cloud login uses Host-owned credentials and PKCE. The renderer receives display-safe state and bounded business results. Cloud sessions bind a server-owned Sandbox, model credential, optional private desktop, and optional published Bot revision. Cloud mode blocks local Agent, tool, job, terminal, file, browser, and computer execution through Host admission guards. The local mode keeps the existing DSH behavior.

<a id="target-architecture"></a>
## Target architecture

The target release contains four independently versioned surfaces.

| Surface | Owner | Contents | Release unit |
| --- | --- | --- | --- |
| DSH core | DSH | Cordis, Session, generic Remote transport, UI slots, generic Desktop plugin runtime | DSH release |
| Cloud contracts | Cloud platform | OpenAPI projection, branded IDs, errors, capabilities, protocol version | `@dsh/cloud-contracts` |
| Cloud plugin | Cloud platform | Host service, Client UI, Desktop adapter, cloud protocol client, local admission guard | `@deepseek-ai/dsh-cloud-plugin` |
| Cloud service | Cloud platform | API, Worker, PostgreSQL, RustFS, private desktop, console, migrations | `@dsh/server` deployment |

The runtime flow is DSH Core loading the cloud plugin, the plugin registering Host Remote and Client slots, the Host owning OIDC credentials, and the plugin sending HTTPS requests to dsh-server through the Host transport. The service then authorizes the tenant and Workspace and dispatches work to the selected remote resources.

The DSH profile contains an installation row for the cloud plugin. The Web and Desktop bundles consume the installed package through the plugin loader. The profile does not add dsh-server runtime dependencies to the DSH process.

The plugin package contains these entry faces.

| Face | Entry | Responsibility |
| --- | --- | --- |
| Cordis Host | `./lib/index.js` | Register `dshCloud`, guards, local read-only actions, and lifecycle cleanup |
| Client | `./lib/client.js` | Register the cloud panel, right sidebar tab, conversation, composer, Bot sidebar, and settings section |
| Remote declaration | `./lib/remote.js` | Export the typed `dshCloud` Remote namespace |
| Desktop adapter | `./lib/desktop-adapter.js` | Own OS credential storage, PKCE callback state, token rotation, and bounded IPC |
| Protocol client | `@dsh/cloud-contracts` | Validate server responses and protocol capabilities |

The DSH core only consumes generic faces. It does not import `CloudPanel`, `DshCloudService`, `DesktopCloudOwner`, RustFS types, or dsh-server route names.

<a id="scope"></a>
## Scope

The upgrade includes the following work.

- Extract the protocol types and error model from the current client and server surfaces.
- Move the cloud Host, Client, Remote, and Desktop adapter into an independent plugin repository.
- Add a generic Desktop plugin runtime and bounded adapter interface to DSH.
- Replace direct cloud imports in Desktop, API remotes, and bundle manifests with plugin discovery or package metadata.
- Publish the plugin as a tarball and registry package with a compatibility matrix.
- Verify Web, source Desktop, installed Windows Desktop, local mode, cloud mode, logout, reload, plugin unload, and rollback.
- Keep dsh-server deployment and its database, Worker, RustFS, and desktop lifecycle independent.

The upgrade excludes the following work.

- Replacing Fastify, PostgreSQL, RustFS, OIDC, or the Sandbox Worker.
- Moving cloud execution into the DSH Host process.
- Sharing local DSH tools or local Agent instances with a cloud session.
- Copying cloud files, cloud history, cloud credentials, or private Bot instructions into local storage.
- Changing the cloud session binding model.
- Adding knowledge base, ontology, memory, or storage product features unrelated to the plugin boundary.

<a id="compatibility-policy"></a>
## Compatibility policy

The first external plugin release uses protocol version 1 and keeps the current server API paths. A plugin must call `/server-info` before enabling cloud controls. It checks the server ID, protocol version, minimum client version, execution mode, local fallback policy, and required capabilities.

The plugin applies this compatibility policy.

| Condition | Plugin behavior |
| --- | --- |
| Protocol is supported | Enable login and cloud resources |
| Protocol is outside the supported range | Show an upgrade message and keep local execution policy explicit |
| Server reports cloud execution disabled | Show the server capability state and keep cloud actions unavailable |
| Worker is unavailable | Keep resource navigation available and report the affected operation failure |
| Cloud credentials are missing | Start the configured OIDC flow or report the stored-session state |
| Cloud plugin is absent | DSH starts in its ordinary local composition |
| Plugin unload has an unconfirmed revoke | Keep the local execution fence until the adapter confirms cleanup |

Package compatibility uses peer ranges for DSH faces and exact protocol major versions for cloud contracts. The plugin records the DSH build identity and protocol version in its release manifest. The server records the minimum compatible protocol and client version in `/server-info`.

The old package name `@deepseek-ai/dsh-cloud-server` remains a forwarding package for one release cycle. It exposes the same faces and prints a migration diagnostic through the plugin manager. The forwarding package contains no second implementation.

<a id="upgrade-phases"></a>
## Upgrade phases

The phases are sequential. Each phase has a deliverable and an exit gate. A later phase cannot replace missing evidence from an earlier phase.

### U0. Freeze the current behavior

Record the current DSH branch, dsh-server version, protocol version, plugin package checksum, Worker image, database migration level, and installed Desktop build. Capture the current Web and Desktop entry flows before changing package placement.

The phase delivers a baseline manifest, current API compatibility report, current cloud plugin archive, and a list of user-visible flows. The exit gate requires passing cloud plugin tests, DSH Client and Host type checks, the existing Web smoke flow, and a documented Windows acceptance gap if an installed Desktop run is unavailable.

### U1. Extract the cloud contracts

Create `@dsh/cloud-contracts` with the current request types, response parsers, branded resource IDs, error codes, capability records, and protocol version. Generate the OpenAPI projection from the server route schemas and compare it with the current Client request paths.

The phase keeps the old package exports as type aliases or forwarding exports while consumers migrate. It adds contract tests for success, malformed response, unsupported capability, stale epoch, binding revision mismatch, and unknown operation state.

The exit gate requires the dsh-server API tests to consume the new contract package, the plugin tests to consume it through the package export, and a clean package installation to reject an invalid response before it reaches UI state.

### U2. Build the external cloud plugin

Create a standalone repository for `@deepseek-ai/dsh-cloud-plugin`. Move the current Host and Client implementation into the repository while preserving the public package faces. Keep the existing cloud UI slots and localized dictionaries. Move the Desktop owner, transport, local read-only adapter, and export adapter behind the plugin Desktop entry.

The plugin repository receives its own Host and Client TypeScript projects, browser fixtures, Desktop adapter tests, package build, tarball pack test, and compatibility test against a DSH fixture profile. Source imports use DSH public package exports and peer dependencies.

The exit gate requires a packed plugin to load into a clean DSH profile, register the cloud entry, and dispose all registrations when the plugin is removed.

### U3. Add the generic Desktop plugin runtime

Add a DSH-owned Desktop runtime that discovers a plugin adapter from package metadata. The runtime owns adapter startup order, bounded IPC envelopes, request cancellation, process disconnect handling, plugin reload fencing, and adapter disposal.

The generic runtime accepts an adapter ID, a version, a start function, a bounded message channel, and a disposal function. It does not understand OIDC, cloud origins, server sessions, RustFS, or any cloud error code.

The exit gate requires a fake adapter test for startup, reload, cancellation, malformed message, child disconnect, shutdown, and disposal. Existing Desktop behavior must remain unchanged when no cloud adapter is installed.

### U4. Replace direct DSH imports

Replace the direct cloud import in `apps/desktop/src/host-process.ts` with generic adapter discovery. Move the cloud vault implementation out of `apps/desktop/src/cloud-vault.ts` and let the plugin supply its own `DesktopStore` implementation through the adapter context.

Replace the fixed cloud Remote import in `packages/api/remotes/src/client/index.ts` with plugin Remote registration. The Web bundle manifest resolves the installed plugin package from the profile. The Desktop and Web package manifests declare the plugin as an optional profile capability or installed plugin, with no cloud workspace source reference.

The exit gate is a DSH build with the cloud plugin installed from a packed artifact and a DSH build with the plugin absent. Both builds start. The first exposes cloud UI and the second starts and runs local mode without cloud modules loaded.

### U5. Run the dual-package migration

Publish the new plugin package and the old package-name forwarding alias together. Update the profile catalog to prefer the new package name. Keep existing `dsh-cloud-server` installations loadable through the alias and record the resolved package identity in diagnostics.

The phase validates update, downgrade, plugin unload, profile reload, Web Host reload, Desktop Host reload, and stale package cache behavior. It also verifies that an old plugin receives an explicit protocol compatibility response from a newer server.

The exit gate requires a clean profile install from a tarball, a registry-style install simulation, a failed install rollback, and a successful update from the old alias.

### U6. Validate the complete cloud flow

Run the cloud flow against a test dsh-server deployment. Validate OIDC login, tenant and Workspace selection, Sandbox allocation, stopped Sandbox start, model credential selection, cloud Bot creation, cloud session creation, cloud chat, task polling, file operations, RustFS uploads, private desktop control, logout, token expiry, network suspension, and local mode restoration.

The phase also validates a cloud plugin reload during an active session. The adapter must fence the old client, preserve the safe cleanup marker, and prevent stale responses from changing the new plugin generation.

The exit gate requires Web and installed Windows Desktop evidence, the full contract test set, plugin package checksum, server compatibility report, and an explicit list of unverified production-only controls.

### U7. Cut over the profile

Change the supported DSH profile to install `@deepseek-ai/dsh-cloud-plugin`. Remove the cloud workspace package from the DSH workspace graph after all consumers and test fixtures use the packed plugin artifact. Keep the forwarding alias available from the plugin registry for the compatibility period.

The profile cutover includes a release note, upgrade instructions, package checksum, compatibility matrix, and rollback package. The server release remains independently deployable and can be rolled back without reinstalling DSH when the protocol range remains compatible.

The exit gate requires a fresh profile install, an upgrade from the previous DSH release, a rollback to the previous plugin, and a local-only profile run.

### U8. Remove the compatibility alias

After the compatibility period, publish the final alias removal notice. Update documentation, package catalogs, diagnostics, and support instructions to use `@deepseek-ai/dsh-cloud-plugin`.

The old package name is removed only after install telemetry, support records, and acceptance results show no supported deployment still resolves it. The removal is a package-level change and does not alter cloud session data or dsh-server resources.

<a id="technical-migration"></a>
## Technical migration

### Host and Remote

Move `DshCloudService`, `CloudConnection`, `CloudApiError`, local read-only operations, local Bot export, and compatibility checks into the plugin. Keep the Remote namespace stable during the migration so the Client and Host can update independently.

The plugin Host registers its guards through the generic DSH gateway and tools extension points. It owns the local drain, cloud epoch, stale response checks, task receipt index, and cleanup state. The generic runtime only controls plugin lifetime and IPC.

The Remote response remains display-safe. It never returns access tokens, refresh tokens, private key material, database credentials, RustFS credentials, local file bytes without an explicit request, or unrestricted Host handles.

### Client and UI slots

Move `CloudPanel`, `CloudChat`, `CloudSessionTimeline`, `CloudBotSidebar`, `CloudModels`, `CloudObjectBrowser`, `CloudTaskHistory`, upload recovery, session event projection, view store, and locale dictionaries into the plugin repository.

Keep the slot IDs and resource semantics stable. The plugin registers the right sidebar tab, main conversation, composer bar, Bot directory, settings section, footer action, and resource panel. The DSH core continues to provide the shared visual primitives and conversation container.

### Desktop adapter

Move `DesktopCloudOwner`, `serveDesktopCloud`, OIDC discovery, token rotation, revocation tracking, and the OS credential store adapter into the plugin. The adapter receives a profile path, a bounded IPC channel, an abort signal, and a generic logger from DSH.

The adapter uses a profile journal with `ready`, `blocked`, and `revocationPending` states. A failed revocation or failed credential cleanup keeps the local execution fence. Plugin unload closes pending requests and disposes the adapter without replaying cloud operations.

### API remotes and bundle composition

The DSH Remote aggregate exposes a generic plugin contribution point. The cloud plugin contributes its generated `dshCloud` namespace through that point. The bundle patch references the installed plugin identity and version from the profile manifest.

The Web Host checks the plugin artifact identity during startup. The Desktop bundle checks the same identity before launching the cloud adapter. A mismatched package is reported as a plugin compatibility failure with a recovery action.

### dsh-server

The server repository keeps its current API, Worker, console, deployment, and migration ownership. The server publishes the OpenAPI document and protocol capability report. It does not import DSH Client components or load the cloud plugin package.

No database migration is required for the source extraction itself. A database migration is required only when a later server release changes server-owned data, and that migration remains in the dsh-server release process.

<a id="security-and-isolation"></a>
## Security and isolation

The plugin uses a Host-owned transport. Client renderers request bounded operations through Remote. The Host attaches access tokens and validates the active cloud epoch before returning a result.

Cloud mode continues to block local Agent steps, local tools, jobs, terminals, file operations, browser operations, computer-use operations, and local HTTP paths that are outside the explicit read-only allowlist. The plugin must preserve this behavior across package loading, plugin reload, token expiry, network suspension, and logout failure.

The server continues to enforce tenant, Workspace, role, resource ownership, runtime state, Bot revision, object scope, quota, and operation authorization. Client-side disabled controls provide guidance. Server authorization remains the source of execution permission.

The plugin package is distributed with a SHA-256 checksum and package publisher identity record. Release automation verifies the tarball contents, package exports, generated contract version, and absence of server infrastructure dependencies. Profile installation records the package name, version, checksum, and DSH build identity.

<a id="upgrade-and-rollback"></a>
## Upgrade and rollback

The upgrade changes the DSH package graph and plugin artifact. It does not rewrite cloud sessions, Bot revisions, Sandbox files, RustFS objects, or local Session data.

The supported update sequence is as follows.

1. Check the DSH build version, installed plugin identity, plugin checksum, and server protocol report.
2. Confirm that active cloud operations are either settled or visible through their operation IDs.
3. Install the new plugin package beside the current package in the profile staging area.
4. Verify package exports, contract version, DSH peer range, and Desktop adapter metadata.
5. Reload the Host and Client through the normal plugin lifecycle.
6. Reconnect the cloud source and reread `/server-info`, `/me`, selected tenant, Workspace, resource lists, and active session binding.
7. Resume the user-visible flow only after the new generation has passed the compatibility check.

The rollback sequence restores the previous plugin artifact and profile manifest, reloads the Host and Client, rereads compatibility state, and keeps server operations untouched. An operation with an unknown outcome is reconciled by its original operation ID. The client does not resubmit it during update or rollback.

The server update sequence remains independent. If a server update changes the protocol range, deploy the server first, run compatibility checks, then update the plugin. If the server must roll back, restore a server version whose protocol range includes the installed plugin.

<a id="test-matrix"></a>
## Test matrix

| Area | Required checks | Evidence |
| --- | --- | --- |
| Package | Exports, peer ranges, tarball contents, checksum, forwarding alias | Pack test and manifest report |
| Host | Login, refresh, request, logout, epoch, stale response, local drain | Host unit tests and protocol fixtures |
| Client | Panel, chat, Bot, Sandbox, credential, desktop, files, uploads, errors | Client tests and browser fixture |
| Desktop | OS vault, rotation, revoke, cleanup marker, IPC, reload, shutdown | Desktop adapter tests and installed build run |
| DSH integration | Plugin present, plugin absent, profile reload, package update | Clean profile smoke tests |
| Server | `/server-info`, OpenAPI, authorization, binding, operation state | dsh-server contract and integration tests |
| Web | Login, cloud panel, right sidebar, conversation, logout, local mode | Browser acceptance record |
| Windows | Install, startup, PKCE callback, cloud chat, plugin update, rollback | Windows Desktop acceptance record |
| Recovery | Network loss, token expiry, server suspension, failed revoke, unknown operation | Failure matrix and recovery report |
| Security | Renderer token absence, tenant isolation, Workspace isolation, package publisher identity and tarball checksum | Security test report |

The plugin test suite runs against a DSH fixture profile with a packed artifact. Workspace source resolution is retained only for plugin development and unit tests. The release gate must exercise the installed artifact path.

<a id="observability"></a>
## Observability

Every cloud plugin load records package name, package version, checksum, DSH build identity, protocol version, and server identity without recording tokens. Login, logout, protocol rejection, plugin reload, adapter disposal, and local execution fence changes emit structured diagnostics.

Every request retains the server operation ID or idempotency key when the protocol provides one. Unknown results retain the reference for explicit reconciliation. Logs redact access tokens, refresh tokens, model API keys, private Bot instructions, file contents, and presigned storage URLs.

The plugin manager exposes the resolved plugin package and compatibility result. The cloud panel exposes user-facing recovery actions for protocol mismatch, unavailable Worker, missing Sandbox, expired authentication, and unconfirmed cleanup.

<a id="risk-register"></a>
## Risk register

| Risk | Impact | Mitigation | Release gate |
| --- | --- | --- | --- |
| DSH peer API drift | Plugin fails during load or loses UI contributions | Peer ranges, fixture profile, public extension contracts | Clean profile load |
| Desktop adapter lifecycle mismatch | Token or local execution fence remains in an unsafe state | Generic runtime, generation fence, adapter tests, failure journal | Revoke and unload tests |
| Remote contract mismatch | Cloud controls show stale or invalid state | Generated contracts, `/server-info`, strict response parsing | Protocol matrix |
| Package cache resolves old artifact | User sees an older UI or behavior | Checksum, package identity diagnostics, clean profile test | Artifact identity check |
| Server and plugin release skew | Requests fail or become unavailable | Protocol range, staged update sequence, rollback matrix | Cross-version tests |
| Alias removal too early | Existing profiles cannot update | One-cycle forwarding alias and install telemetry | Alias usage review |
| Plugin unload during an operation | User loses the ability to reconcile work | Preserve operation ID, abort local viewers, never replay | Reload and unknown-result tests |
| Renderer receives sensitive state | Credential exposure | Host-only token handling and bounded Remote values | Renderer inspection test |

<a id="release-checklist"></a>
## Release checklist

Before publishing the first external plugin release, complete every item below.

- The contracts package has a version, changelog entry, generated OpenAPI projection, and compatibility tests.
- The plugin package has independent Host, Client, Desktop, and Remote entry exports.
- The plugin package contains no imports from DSH private source paths.
- The plugin package contains no PostgreSQL, RustFS server credentials, Docker, Worker, or server process dependencies.
- DSH can start with the plugin installed from a packed artifact.
- DSH can start with the plugin absent and execute the existing local flow.
- Desktop adapter tests cover token rotation, revoke failure, cleanup marker, reload, and shutdown.
- Web and installed Windows Desktop acceptance records exist.
- The server compatibility report and plugin compatibility matrix agree.
- The old package alias resolves the new implementation and carries a removal notice.
- Tarball contents, SHA-256 checksum, package publisher identity, and package exports are recorded.
- Upgrade and rollback instructions have been executed against a disposable profile.
- No database migration is claimed for source extraction unless a server-owned schema change exists.

<a id="acceptance-evidence"></a>
## Acceptance evidence

The upgrade is complete when a reviewer can reproduce these results from a fresh profile.

1. Install the cloud plugin package without installing the dsh-server service package into DSH.
2. Start DSH Web and Desktop with the plugin loaded.
3. Confirm that the DSH cloud entry, right sidebar resource tab, cloud conversation, Bot sidebar, and settings section load through plugin registrations.
4. Log in to a test dsh-server and create a cloud session bound to a ready Sandbox and model credential.
5. Send a cloud prompt and observe the server-owned operation and response.
6. Close and reopen the panel, reload the plugin, and reconcile the original operation without replaying it.
7. Sign out and confirm that local DSH execution resumes only after cleanup and revocation are confirmed.
8. Remove the plugin and confirm that DSH starts in local mode with no cloud module loaded.
9. Install the previous plugin artifact and confirm rollback restores the previous compatible behavior.

The evidence set includes the packed plugin checksum, clean profile manifest, protocol report, Host and Client test results, Web record, Windows record, rollback record, and any explicitly unverified platform or production controls.

<a id="related-sources"></a>
## Related sources

- [Cloud plugin package](../packages/cloud/server/README.md)
- [Cloud client integration guide](https://github.com/alayai/dsh-server/blob/main/docs/DSH_CLIENT_INTEGRATION.md)
- [Cloud native integration report](https://github.com/alayai/dsh-server/blob/main/docs/DSH_NATIVE_INTEGRATION_REPORT.md)
- [Cloud plugin and Bot integration plan](https://github.com/alayai/dsh-server/blob/main/docs/DSH_CLOUD_PLUGIN_AND_BOT_INTEGRATION_PLAN.md)
- [DSH server package](https://github.com/alayai/dsh-server/blob/main/README.md)
- [DSH server package manifest](https://github.com/alayai/dsh-server/blob/main/package.json)
