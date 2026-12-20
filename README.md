# oc-go-multi-auth

> **Multi-account API key rotation for [OpenCode](https://opencode.ai) Go subscription.**

Run multiple OpenCode Go accounts side-by-side through OpenCode's own `opencode-go` provider. The plugin keeps a working account sticky across the live process and moves to another account only when the provider reports a credential, quota, or entitlement problem.

The accounts are the Go API keys you store in OpenCode itself. OpenCode keeps several keys for its `opencode-go` integration; the plugin treats every one of them as a pool account, adds a preference role to each, and swaps the key on each request through OpenCode's public session hooks. OpenCode's stock `opencode-go` provider, protocol, and transport stay in place.

Version 2 supports OpenCode 2 only. On OpenCode 1, use `oc-go-multi-auth@1`; see [Upgrading from 1.x](#upgrading-from-1x).

![License](https://img.shields.io/github/license/imarshallwidjaja/oc-go-multi-auth)
![GitHub last commit](https://img.shields.io/github/last-commit/imarshallwidjaja/oc-go-multi-auth)

---

## Features

- **Multi-account failover** — When a request fails on credentials or quota, the plugin marks the failing account and lets OpenCode's own retry run the next attempt with another account.
- **OpenCode is the account store** — Add, remove, and rename keys in OpenCode's provider settings. The plugin keeps no copy of any key.
- **Live changes** — A key added in OpenCode joins rotation without a restart, a removed key stops being used at once, and role changes apply to the next request.
- **Preference roles** — Tag a paid-overage account as `overage_fallback` so the plugin prefers primaries and leaves overage as soon as a primary is available again. Set an account to `disabled` so the plugin never chooses it. OpenCode itself can still send its active credential while rotation is paused or inactive; see [Roles](./docs/account-management.md#roles).
- **Live-session account stickiness** — OpenCode's active credential is the preferred starting account. Successful requests keep using the same account while it remains preferred.
- **Safe response classification** — HTTP 401/402 and clear credential or entitlement signals block an account for the process. A rejected key (HTTP 401, or a body that reports an invalid key or failed authentication) is also marked as needing sign-in on its OpenCode connection. Clear quota, rate, or usage signals apply a bounded cooldown. Engine overload and unknown 429 responses are left to OpenCode without penalizing an account.
- **Quota report** — `/go-usage` lists every pool account, queries `GET https://opencode.ai/zen/go/v1/usage` for each account that is not disabled, and marks disabled ones `not queried`. The report leads with the summed leftover percent for the 5-hour, weekly, and monthly windows across accounts whose lookup succeeded. A rate-limited window is left out of that window's sum. Each account lists remaining vs used percent. Remaining dollars are not on that endpoint today.
- **Plugin only** — Installs as a plugin; OpenCode's code and provider configuration are unchanged. The one-time 1.x import adds your 1.x keys to OpenCode's credential store, where they stay if you remove the plugin.

---

## Installation

Add the [npm package](https://www.npmjs.com/package/oc-go-multi-auth) to the `plugins` key in `~/.config/opencode/opencode.json`. OpenCode installs it and loads the package's `./tui` entry for the terminal UI automatically:

```json
{
  "plugins": ["oc-go-multi-auth"]
}
```

`opencode plugin add oc-go-multi-auth` adds the same entry from the command line. A bare package name stays on the version OpenCode first installed. To move to a newer release, run `opencode plugin update oc-go-multi-auth`, or name the version in the entry, for example `oc-go-multi-auth@2.0.0`. See OpenCode's [plugin documentation](https://opencode.ai/docs/plugins) for version ranges that update automatically.

**Prerequisites:**
- [OpenCode](https://opencode.ai) 2.6.3 through 2.x. On another OpenCode 2 or later release, plugin setup fails with `oc-go-multi-auth requires OpenCode >=2.6.3 <3 (OpenCode <version>).`
- One or more Go API keys from [opencode.ai/auth](https://opencode.ai/auth)
- [Bun](https://bun.sh) 1.x for local development. The package is verified with Bun 1.4.2.

### Source setup

Clone and build the current source for development and verification:

```sh
git clone https://github.com/imarshallwidjaja/oc-go-multi-auth
cd oc-go-multi-auth
bun install
bun run build
```

Point the `plugins` entry at the checkout directory with an absolute path. OpenCode reads the directory's `package.json` exports, so the server, TUI, and RPC entries all load from `dist/`:

```json
{
  "plugins": ["/absolute/path/to/oc-go-multi-auth"]
}
```

OpenCode skips a configured path to a single file, such as `dist/index.js`; point at the checkout directory.

Do not use a raw Git package specifier as an installation shortcut: OpenCode 2 installs packages with lifecycle scripts disabled, so the Git install does not run this package's `prepack` build.

---

## Quick Start

### 1. Get your Go API keys

Open [opencode.ai/auth](https://opencode.ai/auth) in your browser and generate one or more Go subscription API keys. Copy each key to your clipboard.

### 2. Store the keys in OpenCode

Add each key to OpenCode Go as an API key in OpenCode's provider settings. In the web app, OpenCode Go's account menu has **Add account**; in the TUI, `/connect` lists OpenCode Go's accounts with **Add account**. OpenCode names each new key "OpenCode Go", with a number added when that name is taken, and you can rename it there; the plugin shows that name as the account label.

Every API key stored for OpenCode Go is a pool account. Each new key starts with role `primary` and joins rotation without a restart. When you upgrade from 1.x, keys without a role stay `disabled` until the [1.x import](#upgrading-from-1x) completes.

Keep a `primary` key as OpenCode's active credential. While rotation is paused or inactive, OpenCode sends its active credential itself, whatever its role.

### 3. Set roles

Run `/go-accounts` inside OpenCode, choose an account, and pick a role: `primary` (the default), `overage_fallback` for a paid-overage safety net, or `disabled` to park it. The change applies to the next request.

---

## Account Management

| Where | Action | Purpose |
|---|---|---|
| OpenCode provider settings | Add, remove, or rename a Go API key | Change which keys are in the pool and their labels |
| OpenCode | `/go-accounts` | List pool accounts and change an account's role |
| OpenCode | `/go-usage` | Quota report for every pool account |

The pool holds only API-key credentials of the `opencode-go` integration. A connection OpenCode builds from an environment variable such as `OPENCODE_API_KEY`, and a shared sign-in identity from another integration, are never pool members.

Both slash commands come from the package's `./tui` entry and reach the server through the plugin's RPC, so they also work against a remote OpenCode server that has the plugin configured. The terminal that shows them must load the package too: a client connecting with `opencode --server <url>` reads its own `~/.config/opencode/cli.json`, and with an empty client configuration the commands do not appear. Add the package there (the server keeps it in `opencode.json`):

`~/.config/opencode/cli.json` on the client machine:

```json
{
  "plugins": ["oc-go-multi-auth@2.0.0"]
}
```

Name the version, or run `opencode plugin update oc-go-multi-auth` on that machine: a bare entry stays on the version that machine installed first, so a client set up under 1.x would otherwise keep loading the 1.x commands.

Select `/go-usage` or `/go-accounts` from slash completion or the command palette. Use Up/Down, PageUp/PageDown, Home/End, and Enter to browse account details; Escape closes the report.

See [docs/account-management.md](./docs/account-management.md) for details.

---

## How Rotation Works

1. **Successful requests stay sticky** — The process starts from OpenCode's active credential and reuses one account while it stays preferred.
2. **Clear credential failures move to another account** — Invalid credentials are blocked for the process, and a rejected key's connection is marked as needing sign-in; quota, rate, and usage failures cool down temporarily and become eligible automatically. The plugin asks OpenCode's retry loop for an immediate retry, which then uses the next account; OpenCode's own attempt limit still applies.
3. **Provider responses stay authoritative** — Overload and unknown 429 responses do not rotate. Every attempt reaches the provider and returns a real response rather than a synthetic exhaustion error.

The plugin does not change OpenCode's active credential while it rotates. See [docs/quota-rotation.md](./docs/quota-rotation.md) for details.

**Known limitation:** OpenCode records the active credential on each session step, while the plugin swaps keys per request. Provider-side replay data that one account produced, such as encrypted reasoning or item ids, may therefore be replayed to another account. If that causes HTTP 400 responses, report it to OpenCode.

---

## Storage

| Data | Stored by | Where |
|---|---|---|
| Go API keys and their labels | OpenCode | OpenCode's credential store for the `opencode-go` integration |
| Account roles | the plugin | OpenCode's plugin storage, keyed by credential id |
| 1.x import state (completion marker, and the credential id that was active before the import added a key, kept until the import completes) | the plugin | OpenCode's plugin storage |

The plugin writes no account file and no rotation file. Its log is `~/.config/opencode/oc-go-multi-auth.log`.

---

## Upgrading from 1.x

### Upgrade steps

1. Update OpenCode to 2.6.3 or later (but still 2.x) on the server. Version 2.0.0 refuses to set up on older OpenCode 2 releases.
2. Decide which OpenCode Go keys belong in the pool. Every API key stored for OpenCode Go in OpenCode 2 joins the pool, including keys that were never in the 1.x pool. Keys that are not in the 1.x file become `primary` when the import completes. Remove such keys in OpenCode's provider settings before upgrading, or set them to `disabled` with `/go-accounts` right after the first 2.0.0 load.
3. Put the 1.x account file, `~/.config/opencode/opencode-go-accounts.json`, on the machine and user account that run the OpenCode 2 server, before OpenCode 2 first loads 2.0.0. A running OpenCode 2 server loads it as soon as you save the configuration change or run `opencode plugin update` in the next step, and the import reads the file at that moment.
4. In `~/.config/opencode/opencode.json` on the server, set the `plugins` entry to `oc-go-multi-auth@2.0.0`, or keep `oc-go-multi-auth` and run `opencode plugin update oc-go-multi-auth` on the server's machine (or pass `--server <url>`). A bare name stays on the version OpenCode installed first, which may be 1.x.
5. Remove every `oc-go-multi-auth` entry under the legacy `plugin` key from configuration files OpenCode 2 reads. OpenCode 2 still reads that key and adds its entries to `plugins`.
6. On each client machine, check `~/.config/opencode/cli.json`. OpenCode 2 copies OpenCode 1's `tui.json` plugin list there, so it may still list a 1.x entry. Set the entry to `oc-go-multi-auth@2.0.0`, or run `opencode plugin update oc-go-multi-auth` on that machine; a bare entry stays on the version that machine installed first. Leave other plugins unchanged.
7. If you still run OpenCode 1, keep its `oc-go-multi-auth@1` pin out of every file OpenCode 2 reads. Two entries for the same plugin id conflict.
8. Remove the global 1.x command line tool if you installed it: `bun remove --global oc-go-multi-auth`. It would otherwise keep editing a file 2.0.0 no longer reads.
9. Check `~/.config/opencode/oc-go-multi-auth.log` on the server for `legacy accounts imported`, then check roles with `/go-accounts`. Saving the configuration usually reloads the plugin at once; if nothing was logged, restart the server with `opencode service restart` (background service) or by stopping and starting `opencode serve`. Closing and reopening the terminal does not restart the background service.
10. If the log says `legacy account import found nothing to import`, the import is complete and does not run again. Add your keys in OpenCode's provider settings and set their roles with `/go-accounts`.

### What changed

Version 2.0.0 changes the account store and drops OpenCode 1:

- **OpenCode 1 is no longer supported.** On OpenCode 1, version 2 does nothing except write `oc-go-multi-auth 2.x requires OpenCode 2; pin oc-go-multi-auth@1 for OpenCode 1` to `~/.config/opencode/oc-go-multi-auth.log`. On OpenCode 1, pin the package to `oc-go-multi-auth@1` in OpenCode 1's configuration.
- **Keys live in OpenCode.** The plugin no longer reads `~/.config/opencode/opencode-go-accounts.json` after the one-time import below, and no longer writes `opencode-go-rotation.json`.
- **Removed:** the `oc-go-multi-auth` command line tool, **Add Go Account** in OpenCode 1's provider connect flow, and adding or removing accounts in `/go-accounts`. Manage keys in OpenCode's provider settings instead.
- **RPC:** `GoAccountsRpc` keeps `list`, `setRole`, and `usage`. `add` and `remove` are gone.
- **New role:** `disabled` replaces the enabled flag.

### The 1.x import

When the server first loads it on OpenCode 2, the plugin imports your 1.x keys, labels and roles once into OpenCode's credential store. It never modifies the 1.x file. Until the import completes, OpenCode Go keys without a saved role stay `disabled`. OpenCode makes each key it adds active, so if an import stops partway, an imported key may stay active; the plugin restores the previously active credential only when the import completes.

After upgrading, check the active credential in OpenCode and the roles in `/go-accounts`. For import details, the lock file, and recovery when the import keeps failing, see [Upgrading from 1.x](./docs/account-management.md#upgrading-from-1x).

---

## Development

```sh
git clone https://github.com/imarshallwidjaja/oc-go-multi-auth
cd oc-go-multi-auth
bun install
bun test       # unit tests
bun run build  # builds declarations and the package entrypoints
bun run typecheck  # tsc --noEmit
node scripts/verify-package.mjs  # build, pack, and smoke-test the installed tarball
```

Maintainers publishing to npm: see [docs/publishing.md](./docs/publishing.md).

---

## Architecture

```
index.ts ── setup() ──▶ v2.ts ──▶ v2-transport.ts (session hooks)
                             ├─▶ accounts.ts (credential pool, roles)
                             ├─▶ legacy-import.ts (1.x account file, once)
                             ├─▶ pool.ts (selection, cooldowns, settlement)
                             └─▶ rpc.ts (account RPC contract)
tui.ts ── /go-accounts, /go-usage ──▶ tui-flows.ts

shared: classification.ts (failure classifier)
        destination.ts (request-destination check)
        usage.ts (quota report)
```

See [docs/architecture.md](./docs/architecture.md) for the full breakdown.

---

## License

MIT. See [LICENSE](./LICENSE).
