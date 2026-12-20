# Authentication

How `oc-go-multi-auth` gets its keys onto OpenCode Go requests.

---

## Overview

OpenCode's Go subscription uses **API key authentication**. Each Go account comes with a unique API key from the OpenCode dashboard.

OpenCode stores the keys. Its `opencode-go` integration can hold several API-key credentials, and the plugin uses each of them as a pool account. On each `opencode-go` request the plugin replaces the credential OpenCode attached with a pool key. It keeps no key of its own and does not change which credential OpenCode has marked active.

---

## Getting Go API Keys

1. Open [opencode.ai/auth](https://opencode.ai/auth) in your browser.
2. Sign in with your Go subscription account.
3. Generate an API key and copy it. It looks like `go_xxxxxxxxxxxx`.
4. Repeat for each Go subscription you want to use.

Each key is tied to one Go subscription and its quota.

---

## Storing Keys in OpenCode

Add each key to OpenCode Go as an API key in OpenCode's provider settings: OpenCode Go's account menu in the web app, or `/connect` in the TUI. The key joins the pool as a `primary` account without a restart. See [account-management.md](./account-management.md#pool-membership) for which credentials count as pool accounts.

OpenCode routes Go requests only while OpenCode Go has a connection. A stored key, or a connection from an environment variable such as `OPENCODE_API_KEY`, satisfies that. When at least one stored API key has a role other than `disabled`, the plugin writes a pool key onto each request, including requests that OpenCode prepared with the environment key. With no such key, the plugin logs `rotation inactive` with the reason "no enabled OpenCode Go key credentials", and requests keep OpenCode's own credential.

---

## Session Hooks

OpenCode 2 keeps its stock `opencode-go` provider, model protocols, and transports. The plugin registers session hooks scoped to `opencode-go`:

- `http.request` replaces the existing `Authorization: Bearer` or `x-api-key` value with the chosen pool key. Requests without a credential header are not touched.
- `experimental.ws.handshake` does the same for a WebSocket connection's headers. A changed key makes OpenCode open a new socket.
- `http.response`, `experimental.ws.receive`, and `retry` observe outcomes and steer OpenCode's retry; see [quota-rotation.md](./quota-rotation.md#retries-in-opencode).

Both credential-writing hooks write a key only after the authorization check described in [Credential authorization](./architecture.md#credential-authorization) passes: the provider must still belong to the Go integration, and the request's URL must lie under a base URL that OpenCode's current configuration gives Go.

Nothing is placed in provider settings, and no provider package, model package, or transport is replaced.

---

## Troubleshooting

The plugin logs to `~/.config/opencode/oc-go-multi-auth.log`. Log entries name labels, credential ids, and reasons, never a key.

**A key shows "Sign in required" or "Needs sign-in" in OpenCode**
→ The provider rejected the key (HTTP 401, or a response body reporting an invalid key or failed authentication), so the plugin blocked it for the process and set its connection's status to "OpenCode Go rejected this API key. Add a new key in OpenCode's provider settings, then remove this one." OpenCode cannot change a stored credential's key. Generate a new key at [opencode.ai/auth](https://opencode.ai/auth), add it in OpenCode's provider settings (it becomes a new `primary` credential; set another role with `/go-accounts` if needed), then remove the rejected credential, which ends its block and clears its status. Afterwards check OpenCode's active credential for OpenCode Go and switch it to a `primary` key if needed: OpenCode makes a newly added key active, and removing the active key may activate a `disabled` one. See [Keys That Need Sign-In](./account-management.md#keys-that-need-sign-in).

**Requests do not rotate**
→ Check that the keys are API-key credentials of OpenCode Go and that their role is not `disabled`; `/go-accounts` lists every pool account. A key from an environment variable such as `OPENCODE_API_KEY` is never a pool member. A `rotation inactive` entry in the log gives the reason.

**Keys show as `disabled` in `/go-accounts` although no role was set**
→ The 1.x account import has not completed, and the log has the entry `Go credentials without a role stay disabled until the 1.x account import completes`. Until the import completes, a key without a stored role is held back, because it may be an imported overage or disabled key whose role was not saved yet. If the import keeps failing, those keys stay disabled until it succeeds. Check the import result in the log, then repair a malformed file, check the lock holder, or restore the OpenCode Go integration binding, depending on the reported cause; see [When the import keeps failing](./account-management.md#when-the-import-keeps-failing). Without a 1.x file the import completes at the first load and no key is held back.

**`rotation inactive`: "OpenCode Go connections could not be listed"**
→ Run `/go-accounts` to retry the credential read. Until it succeeds, OpenCode uses its active credential regardless of role.

The plugin could not list OpenCode Go's credentials, or could not read one credential's key or stored role; the second case also logs `Go credential or role could not be read` with the credential id. Rotation pauses, and the RPC returns "Could not list OpenCode Go credentials.", so `/go-accounts` shows "Could not load OpenCode Go accounts." and `/go-usage` shows "Failed to load OpenCode Go usage." Each account's blocks, cooldowns, and needs-sign-in status are kept, and keys held back as `disabled` stay held back. The plugin reads again at the next credential change and whenever `/go-accounts` or `/go-usage` runs. While rotation is paused, an OpenCode Go request (HTTP or WebSocket handshake) also starts another read in the background, at most once every 10 seconds; the request itself goes ahead with OpenCode's own credential. Rotation resumes when a read succeeds. The plugin logs this entry once when reads start failing, not at every retry; it logs it again only after a successful read and a new failure.

**`rotation inactive`: "OpenCode Go is bound to the … integration, which account rotation does not support."**
→ The provider now belongs to another integration, such as a Console one, and the plugin deliberately leaves its requests alone. Rebind `opencode-go` to the Go integration in OpenCode's configuration to use the pool; the plugin does not change that binding.

**`rotation inactive`: "The request to … is not under a base URL configured for OpenCode Go"**
→ A request for the Go provider was headed somewhere other than the Go provider's base URL (`settings.baseURL`), the selected model's, or the selected variant's, so the plugin left the host's credential on it. This protects a request that was prepared for another gateway, for example before a rebind. It also means a plugin that reroutes Go traffic with a `model.request` hook is not supported by rotation. The message names the destination's origin only, never a path or query. If the message says the base URL "contains an unresolved `${...}` variable", the configuration value was not expanded; fix the variable. If it says no base URL is configured, set `settings.baseURL` for the provider.

**Plugin setup fails with "oc-go-multi-auth requires OpenCode >=2.6.3 <3 (…)"**
→ The text in parentheses names the cause. `OpenCode <version>` means the host version is outside the supported range; update OpenCode. "missing plugin APIs" means the host lacks one of the plugin APIs the plugin needs, including the APIs that let plugins add and activate credentials.

**OpenCode 1 logs "oc-go-multi-auth 2.x requires OpenCode 2; pin oc-go-multi-auth@1 for OpenCode 1"**
→ Version 2 does nothing on OpenCode 1. Pin the package to `oc-go-multi-auth@1`.

**Accounts from 1.x are missing**
→ Check the log. The import logs one entry per run, except when it already completed in an earlier run:
- `legacy accounts imported`: the import completed.
- `legacy account import found nothing to import`: the 1.x file was missing or held no accounts. The import is recorded as complete and does not run again.
- `legacy account import postponed`: another process held `opencode-go-accounts.json.lock` for the whole two-second wait. The import runs again the next time the server loads the plugin, for example after `opencode service restart`. The entry's reason reads "the legacy account file `<path>` is locked by an OpenCode 1.x edit or another OpenCode 2 import; if you have confirmed that process has stopped, delete `<path>`.lock". A lock file older than 30 seconds is removed automatically, with a `legacy account import removed a stale lock` entry, unless the process it names is shown to be running. To check a lock yourself, follow the [lock file](./account-management.md#lock-file) steps.
- `legacy account import unsupported`: OpenCode Go was bound to another integration. Restore the binding; the import runs again the next time the server loads the plugin, for example after `opencode service restart`.
- `legacy account import failed`: the reason names the problem, and accounts by their 1-based position in the file. Fix a malformed account file to keep the 1.x roles. The import runs again the next time the server loads the plugin, for example after `opencode service restart`.
- `legacy account import could not restore the active credential`: the import completed, but the credential that was active before it could not be activated again. Activate the credential you want in OpenCode's provider settings.

If the log says `found nothing to import` although you have a 1.x file, the file was missing or empty on the machine and user account that run the OpenCode 2 server when it first loaded 2.0.0. The import does not run again; add your keys in OpenCode's provider settings and set their roles with `/go-accounts`.

Until the import completes, keys without a stored role stay `disabled`; see the entry above about keys shown as `disabled`. See [Upgrading from 1.x](./account-management.md#upgrading-from-1x).
