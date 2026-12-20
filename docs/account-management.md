# Account Management

The Go account pool is the set of Go API keys stored in OpenCode for OpenCode Go. Add, remove, and rename keys in OpenCode's provider settings. Use `/go-accounts` inside OpenCode to change each account's role, and `/go-usage` to see each account's quota.

---

## Overview

| Where | Action | What it does |
|---|---|---|
| OpenCode provider settings | Add a Go API key | Adds an account to the pool with role `primary` |
| OpenCode provider settings | Rename a key | Changes the account's label |
| OpenCode provider settings | Remove a key | Removes the account from the pool |
| OpenCode | `/go-accounts` | Lists pool accounts and changes an account's role |
| OpenCode | `/go-usage` | Quota report for every pool account |

`/go-accounts` and `/go-usage` call the plugin's RPC on the connected server, so they work against a remote server too. See the [README](../README.md#account-management) for the client configuration a remote terminal needs. Right after OpenCode starts, the RPC may not be registered yet, because the plugin first runs the 1.x import and reads the credentials. If `/go-accounts` shows "Could not load OpenCode Go accounts." or `/go-usage` shows "Failed to load OpenCode Go usage.", wait a few seconds and run the command again.

Every change applies to the running plugin without a restart. The plugin re-reads OpenCode's credentials whenever OpenCode reports a credential change for OpenCode Go: a new key joins rotation, a removed key stops being used immediately, and a role change applies to the next request. A role change saved while the last OpenCode window closes still applies when OpenCode starts again. If a read fails, rotation pauses and requests use OpenCode's own credential until a read succeeds; see [Troubleshooting](./authentication.md#troubleshooting).

---

## Pool Membership

Every credential that OpenCode stores for OpenCode Go with the API-key method is a pool account, including a key that was never in a 1.x pool. These are never pool members:

- a connection OpenCode builds from an environment variable such as `OPENCODE_API_KEY`;
- a shared sign-in identity, such as one from another integration;
- a credential stored through a sign-in or another non-API-key method.

A stored key that is empty or contains a line break is skipped.

The account label is OpenCode's name for the credential. OpenCode names a new key "OpenCode Go", with a number added when that name is taken. Rename the credential in OpenCode's provider settings to change the label. A label that is empty, or that contains any pool account's key, is shown as "OpenCode Go".

To add or manage keys:

- In the web app's provider settings, OpenCode Go's account menu lists the accounts and has **Add account**. **Rename** and **Remove** act on the active account, so switch to an account first to rename or remove it.
- In the TUI, `/connect` lists OpenCode Go's connected accounts with **Add account**, and offers rename and remove actions for the selected account.

OpenCode cannot change the key of a stored credential. To replace a key, add the new key and remove the old credential.

The new account starts with role `primary`, or `disabled` while an upgrade from 1.x has not completed (see [Roles](#roles)). Change its role with `/go-accounts`. After adding or removing a key, check OpenCode's active credential and switch it to a `primary` key if needed: OpenCode makes a newly added key active, and removing the active key may activate a `disabled` one.

---

## `/go-accounts`

Select `/go-accounts` from slash completion or the command palette. The list shows one row per pool account with its label, role, masked key hint, and a marker on OpenCode's active credential, followed by a reminder that keys are managed in OpenCode's provider settings:

```
Work  [primary]  key ...x1ab  active in OpenCode
Personal  [primary]  key ...zz99
Backup  [overage_fallback]  key ...7c2d
Old  [disabled]  key ...91fe
Add, remove or rename keys in OpenCode's provider settings.
```

Press Enter on an account to choose its role from `primary`, `overage_fallback`, and `disabled`. A toast confirms the change. If the account was removed in OpenCode after the list opened, the change fails with "Could not change the role. Check the account list and try again." and nothing is written. With no pool accounts, `/go-accounts` shows "No OpenCode Go keys". If the list cannot be loaded, a toast shows "Could not load OpenCode Go accounts." Keys appear only as `...abcd` hints.

`/go-accounts` does not add, remove, or rename accounts. Use OpenCode's provider settings for that.

---

## Roles

| Role | Meaning |
|---|---|
| `primary` | Prefer this account whenever it is available (default) |
| `overage_fallback` | Use only when no primary is available, for accounts with paid overages enabled |
| `disabled` | The plugin never chooses this key, and `/go-usage` does not query it. The key stays stored in OpenCode |

`disabled` controls only the plugin's choice. OpenCode itself still sends its active credential, whatever its role, while rotation is paused after a failed credential read or inactive (for example while OpenCode Go is bound to another integration, or no key is enabled). When you remove the active credential, OpenCode can make another stored key active, which may be a disabled one. Keep a `primary` key as OpenCode's active credential, and remove keys that must never be used instead of disabling them.

Roles are stored in OpenCode's plugin storage under `role:<credential id>`. A credential without a stored role is `primary` once the [1.x import](#upgrading-from-1x) has completed, which on a new installation without a 1.x account file happens at the first load. Until then, a credential without a stored role is treated and shown as `disabled`, because it may be an imported overage or disabled key whose role was not saved yet. The log records `Go credentials without a role stay disabled until the 1.x account import completes` once per process. Setting a role with `/go-accounts` takes effect at once, whether or not the import has completed. A stored value that is not one of the three roles is treated as `disabled` and logged as `invalid account role` until you set a role with `/go-accounts`.

Roles belong to credential ids. Removing a key in OpenCode and adding the same key again creates a new credential, which starts without a stored role.

---

## Starting Account and Failover Order

OpenCode's active credential for OpenCode Go is the preferred starting account. The plugin starts each process there and keeps using it while it remains the preferred available choice. Switching the active credential in OpenCode changes the starting account for the next request; an available `primary` is still preferred over an `overage_fallback`, and a `disabled` key is still skipped. The plugin never changes OpenCode's active credential while it rotates.

When the active credential is not a pool account, for example an environment connection, or its role is `disabled`, the plugin starts from the first `primary` account in credential-id order, or the first account that is not disabled when there is no primary.

Failover walks the pool in credential-id order, starting from the current sticky account, and prefers `primary` accounts over `overage_fallback` accounts. OpenCode creates credential ids in ascending order, so this follows the order in which the keys were stored. Renaming a key or switching the active credential does not change the order.

When another account succeeds after a failover, that account becomes sticky for later requests in the same process.

---

## Keys That Need Sign-In

When the provider rejects a key with HTTP 401, or with a response body that reports an invalid key or failed authentication, the plugin blocks the key for the rest of the process and sets the connection's status to `needs_auth` with the message "OpenCode Go rejected this API key. Add a new key in OpenCode's provider settings, then remove this one." OpenCode then shows the key as needing sign-in: the TUI's `/connect` list shows "Sign in required" on that account, and the web app's provider settings show **Needs sign-in** when it is the active account.

To recover:

1. Generate a new key at [opencode.ai/auth](https://opencode.ai/auth).
2. Add it in OpenCode's provider settings. It becomes a new credential with role `primary`. If it should be `overage_fallback` or `disabled`, set that with `/go-accounts`.
3. Remove the rejected credential in OpenCode's provider settings. That ends its block and clears its status.
4. Check OpenCode's active credential for OpenCode Go and switch it to a `primary` key if needed. OpenCode makes a newly added key active, and when you remove the active key it may activate a `disabled` one.

OpenCode keeps connection statuses per location, and only for the running process. The plugin sets the status in the location whose request was rejected, and when it clears the status, it clears it in every location where it set or found it. Restarting the OpenCode server clears both the block and the status (run `opencode service restart` for the background service, or stop and start `opencode serve`; closing and reopening the terminal does not restart the background service); a key that is still invalid is blocked again at its next rejected request.

Other auth-class failures (HTTP 402, entitlement or access failures, and the missing Go subscription message) block the key for the process without setting this status.

---

## Usage

To see remaining and used percent for each pool account, run `/go-usage`. It lists every pool account, queries `GET https://opencode.ai/zen/go/v1/usage` with the key of each account that is not disabled, and marks disabled accounts `not queried`. The report leads with the summed leftover percent for the 5-hour, weekly, and monthly windows across accounts whose lookup succeeded. A rate-limited window is left out of that window's sum. An account still has usage left when every window status is `ok`. The endpoint returns percent windows; it does not currently return remaining dollars. Per-account HTTP or network failures stay on that account; the rest of the report still prints.

Primaries with OpenCode Go **Use balance** enabled may spend Zen balance without producing a rotatable failure. Disable Use balance on primary accounts when you want strict overage minimization.

---

## RPC

The package's `./rpc` export defines `GoAccountsRpc` (id `oc-go-multi-auth`), the contract the TUI uses. Any client can call it through the server's RPC:

| Method | Input | Result |
|---|---|---|
| `list` | `{}` | `{ accounts }`: each with `id` (credential id), `label`, `role`, `keyHint`, `active` |
| `setRole` | `{ id, role }` | `{ account }`: the updated account |
| `usage` | `{}` | `{ rows }`: one usage row per pool account |

Expected failures use the `rejected` error with a display-safe message:

- "Could not list OpenCode Go credentials." when the credentials cannot be read;
- "Choose a Go account and a valid role." for malformed `setRole` input;
- "That account no longer exists. Reopen the account list." when the id is not a pool account;
- "Could not save the account role." when plugin storage refuses the write.

The RPC is registered only after the 1.x import and the first credential read, so a call right after startup may fail; retry after a few seconds. Results never contain a key.

---

## Upgrading from 1.x

Follow the [upgrade steps](../README.md#upgrade-steps) in the README first.

Version 1 kept its accounts in `~/.config/opencode/opencode-go-accounts.json`. When OpenCode 2 first loads version 2, it imports that file once into OpenCode's credential store. The import reads the file on the machine and user account that run the OpenCode 2 server, during plugin setup. Setup runs each time the server loads or reloads the plugin for a location, not only when the server process starts; saving the plugin configuration can therefore trigger it. Plugin setup waits for the import, and registers the RPC behind `/go-accounts` and `/go-usage` only after the import and the first credential read.

- Each key becomes an OpenCode Go API-key credential labelled with its 1.x label. A 1.x account without a label, or with a label that contains any key from the file, gets OpenCode's default name for a new key.
- Roles carry over. A disabled 1.x account gets role `disabled`.
- When the 1.x file holds the same key more than once, it is imported once, with the strongest role (`primary`, then `overage_fallback`, then `disabled`) and the first non-empty label.
- A key already stored in OpenCode is not added again. Every OpenCode credential holding that key gets the 1.x role, except a credential that already has a stored role.
- A key stored in OpenCode that is not in the 1.x file stays `disabled` until the import completes and then becomes `primary`. Remove such keys before upgrading, or set them to `disabled` with `/go-accounts` right after the first 2.0.0 load.
- Messages about a specific account name it by its 1-based position in the 1.x file, never by label or key.
- While OpenCode Go is bound to another integration, the import does not run and the log records `legacy account import unsupported`. The import runs again the next time the server loads the plugin, for example after `opencode service restart`.

### Lock file

The import takes the 1.x file's lock, `opencode-go-accounts.json.lock`, so two OpenCode processes do not import twice. A lock file older than 30 seconds is treated as left over by a process that stopped mid-edit, unless the process it names is shown to be running. Such an old lock that names this OpenCode process, names no process, or cannot be read counts as left over without that check. The import removes a left-over lock once and continues.

If any other lock is still held after two seconds, the import is postponed to the next plugin load, and the log entry `legacy account import postponed` says: "the legacy account file `<path>` is locked by an OpenCode 1.x edit or another OpenCode 2 import; if you have confirmed that process has stopped, delete `<path>`.lock". To check:

1. Run `cat ~/.config/opencode/opencode-go-accounts.json.lock` to see the process id (`pid`) that holds it.
2. Run `ps -p <pid>`.
3. If no OpenCode or OpenCode 1.x tool is running under that id, or the machine has restarted since the lock was written, delete the lock file.
4. Restart the OpenCode server: run `opencode service restart` for the background service, or stop and start `opencode serve`. Closing and reopening the terminal does not restart the background service, so the import would not run again.

### Active credential

OpenCode makes each credential it creates its active one, so while the import is incomplete, the active credential may be an imported key. If an import stops after adding a key, that key may stay active: the plugin restores the previous credential only when the import completes.

When the import completes, it restores, once, the credential that was active before the import first added a key. That can be any stored OpenCode Go credential, including a sign-in or a shared identity, not only an API key.

- The import acts only while the active credential holds a key from the file. An active credential that holds no key from the file was chosen outside the import and is left alone.
- If you activated one of the imported keys yourself while the import was incomplete, that choice is undone once at completion.
- If the saved credential no longer exists, or no stored credential was active (for example because the connection came from an environment variable), the import activates the first credential, in file order, that holds a file key and has role `primary`. If the file has no `primary` account, the last key the import added stays active; rotation still never uses a `disabled` key.
- If no run ever added a key, the active credential is not changed.
- If restoring the credential fails, the log records `legacy account import could not restore the active credential`. The import still counts as complete and does not try again; activate the credential you want in OpenCode's provider settings.

### Completion and failures

The import is complete when every key in the file is matched to a credential. The plugin then records `legacy-import` in its storage, settles the active credential as described above, deletes the saved active credential, logs `legacy accounts imported`, and does not read the file again. It also records completion when the file does not exist or holds no accounts, logged as `legacy account import found nothing to import`, so a 1.x file created after that is never imported. In that case, add your keys in OpenCode's provider settings and set their roles with `/go-accounts`.

If the import cannot complete, the plugin logs `legacy account import failed` with the reason, does not record completion, and runs the import again the next time the server loads the plugin, for example after `opencode service restart`:

- A file that is not valid JSON, or not an account list, stops the import before any credential is created.
- A failure partway through keeps the credentials already created. The next plugin load matches them as existing keys and continues with the rest.

### When the import keeps failing

Until the import completes, keys without a stored role stay `disabled` (see [Roles](#roles)). Fix the cause the log names:

- **Malformed file** (`legacy account import failed`, not valid JSON or unexpected shape): fix the file so the import keeps the 1.x roles. Removing the file instead makes the import complete at the next plugin load, and every key without a stored role then becomes `primary`; set roles with `/go-accounts` before you remove it. None of its keys are imported; add them in OpenCode's provider settings.
- **Lock** (`legacy account import postponed`): follow the [lock file](#lock-file) steps.
- **Provider bound to another integration** (`legacy account import unsupported`): restore the binding of `opencode-go` to the OpenCode Go integration in OpenCode's configuration.

You can also set every key's role with `/go-accounts`; a stored role applies at once, whether or not the import has completed.

The plugin never modifies the 1.x file. After the import completes you can delete it along with `opencode-go-rotation.json`.

The 1.x command line tool, **Add Go Account**, the add and remove actions in `/go-accounts`, and the `add` and `remove` RPC methods were removed. On OpenCode 1, pin the package to `oc-go-multi-auth@1` in OpenCode 1's configuration, and keep that pin out of every file OpenCode 2 reads. Version 2 does nothing on OpenCode 1 except log `oc-go-multi-auth 2.x requires OpenCode 2; pin oc-go-multi-auth@1 for OpenCode 1`.
