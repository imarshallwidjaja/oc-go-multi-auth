# Architecture

How `oc-go-multi-auth` is built, how the modules interact, and where state lives.

---

## Module Overview

```
src/
├── types.ts           # Account roles and the account type
├── accounts.ts        # Pool membership, credential listing, role store in plugin storage, display summaries
├── legacy-import.ts   # One-time import of the 1.x account file into OpenCode's credential store
├── classification.ts  # Failure classifier
├── pool.ts            # Account policy: membership, availability, cooldowns, roles, advisory usage, claims, settlement
├── v2-transport.ts    # Session hooks for HTTP, WebSocket and retry
├── destination.ts     # Request-destination comparison (origin, path segments, ws/wss)
├── v2.ts              # setupV2(): host check, RPC handlers, import, credential refresh, hook registration
├── opencode.ts        # Provider id and usage endpoint constants
├── rpc.ts             # Portable RPC contract for account management (plain JSON Schema)
├── usage.ts           # Usage endpoint parse, per-account collection, report formatting
├── tui-flows.ts       # /go-accounts and /go-usage flows
├── tui.ts             # setup() for the terminal UI
├── logger.ts          # Plugin log file
├── index.ts           # Default export: setup(), and the OpenCode 1 server() stub
└── __tests__/
```

Package exports:

| Export | File | Loaded by |
|---|---|---|
| `.` | `dist/index.js` | OpenCode 2 server plugin (`setup()`); OpenCode 1 calls its `server()` stub |
| `./tui` | `dist/tui.js` | OpenCode 2 terminal UI (`setup()`) |
| `./rpc` | `dist/rpc.js` | Any client that wants to call the account RPC; it loads no host code |

The package has no `bin`. None of the entries imports an OpenCode package at runtime; plugin API imports are type-only.

---

## Shared Account Policy

`pool.ts` owns every decision about which account carries an attempt:

- **Membership.** `reconcile()` replaces the member list with a fresh credential listing, sorted by credential id. A member whose id and key are unchanged keeps its state (block, cooldown, generation) and takes the new role and label. A new id, or an id whose key value changed, starts fresh. It returns the members that left, so their `needs_auth` status can be cleared.
- **Suspension.** `suspend()` marks the pool unlisted after a failed credential read. Every member keeps its state, but `firstAvailable()`, `probeCandidate()` and `claimCandidate()` select nothing and `enabled` is false until the next `reconcile()`.
- **Order.** Selection walks the members as a ring in credential-id order, starting at the sticky account. OpenCode's credential ids are ascending, so the ring follows the order in which keys were stored, and renaming or activating a key never reorders it.
- **Availability.** An account is available when its role is not `disabled`, it is not auth-blocked, and it is not inside a cooldown. Expired cooldowns are cleared on read.
- **Preference.** An available `primary` wins over an available `overage_fallback`. The sticky account is used when it is the preferred available choice. OpenCode's active credential becomes the sticky account at start and whenever the user switches it, unless its role is `disabled`. Without a usable active credential, the sticky account is the first `primary` in id order, or the first account that is not disabled.
- **Advisory usage.** When the only choice is an overage account and some primaries are cooling, a bounded usage lookup (750 ms, cached 5 s) may return to a cooling primary that still reports quota. OpenCode retries on its own, so the pool remembers which cooling primaries an advisory lease already tried and skips them until they are available again; a failed advisory attempt therefore hands the next retry to the overage account instead of repeating.
- **Claims.** A lookup result is only a proposal, because awaiting it lets other attempts and settlements run. `claimCandidate()` turns a proposal into a lease in one synchronous step: it rejects an account that left the pool, an excluded or no-longer-available account and, for an advisory primary, one whose availability generation changed since the lookup or that was already offered in this cooldown, and it marks the advisory attempt only when it succeeds. Two attempts sharing one lookup therefore cannot both take the same primary.
- **Exclusions.** `firstAvailable()` and `probeCandidate()` accept a set of credential ids to skip. The agent loop passes the accounts its own failed attempts used (see Retry); a probe ignores the set only when every account that is not disabled is in it.
- **Leases and settlement.** A lease records the member, its credential id, the account's availability generation, and a request generation. A success or penalty settles only while the lease's member is still in the pool and its generation is unchanged, and it advances the generation. A lease whose credential was removed or whose key changed therefore settles nothing. Only the newest successful request may move the sticky account, and a request started before the user switched the active credential cannot move it back. A late result therefore cannot overwrite a newer one.
- **Lifecycle.** `dispose()` aborts in-flight usage lookups and makes later settlements no-ops.

`classification.ts` turns a response, a decoded error body, or a parsed WebSocket frame into `auth`, `quota` (with a cooldown), `overload`, or nothing. Bodies are read from a clone, capped at 64 KiB and one second; 2xx bodies are never cloned. See [quota-rotation.md](./quota-rotation.md) for the signal list.

---

## Setup

On OpenCode 1, the root export's `server()` stub writes `oc-go-multi-auth 2.x requires OpenCode 2; pin oc-go-multi-auth@1 for OpenCode 1` to the plugin log once per process and returns no hooks.

On OpenCode 2, `setupV2()` first checks the host. It throws `oc-go-multi-auth requires OpenCode >=2.6.3 <3 (<cause>)` when:

- `ctx.app.version` is outside `>=2.6.3 <3`; the cause is `OpenCode <version>`. Development builds that report `0.0.0-*` skip the version check;
- any of these host APIs is missing; the cause is `missing plugin APIs`: `session.hook`, `rpc.register`, `provider.get`, `event.subscribe`, `integration.get`, `integration.connection.active`, `integration.connection.resolve`, `integration.connection.status`, `integration.connect.key`, `credential.activate`, `storage.get`, `storage.set`.

On a supported host, setup runs these steps in order:

1. awaits the one-time 1.x import (see [1.x import](#1x-import)); a held lock adds at most two seconds;
2. reads the credential pool (see [Credential pool](#credential-pool)); a failed read leaves the pool suspended and does not stop setup;
3. registers the account RPC (`rpc.ts`, handlers in `v2.ts`), so no account edit can run before the import and the first read;
4. registers five session hooks scoped to provider `opencode-go`: `http.request`, `http.response`, `experimental.ws.handshake`, `experimental.ws.receive`, and `retry`;
5. subscribes to the host's event stream for credential changes and for session ends, so a finished session's state can be dropped;
6. reads the credential pool again, to catch a change between the first read and the subscription.

Several plugin instances in one server, such as one per location, share one pool and one serialized refresh queue. Provider authorization and transport state stay per instance. The cleanup function stops the event subscription, disposes the transport (aborting session scopes and clearing its maps), removes its location from the shared rotation, and disposes every registration. Removing the location forgets the `needs_auth` statuses recorded for it, so no later status write goes to it. A refresh that the closing location queued, or requests after it closed (for example after a role edit it started), runs through a location that is still open, so the edit applies in the other open locations. A read the closing location started is discarded when it finishes. The other instances keep rotating. The last instance to stop disposes the shared pool and waits for pending refreshes and status writes.

---

## Credential Pool

OpenCode's credential store is the system of record. `readAccounts()` in `accounts.ts` lists the `opencode-go` integration with `ctx.integration.get()` and keeps only pool members (`isPoolMember()`): connections of type `credential` with method `key` and no shared identity. Environment connections such as `OPENCODE_API_KEY` have type `env` and are never members. Each member is resolved individually with `ctx.integration.connection.resolve()`, so a non-member is never resolved; a value that is not a key, is empty, or contains a line break is skipped. The active connection comes from `ctx.integration.connection.active()` and counts only when it is a member.

Each account is identified by its credential id; its label is OpenCode's name for the credential, with whitespace collapsed. An empty label, or one that contains any member's key, is replaced with "OpenCode Go".

The plugin keeps only its own metadata in OpenCode's plugin storage (`ctx.storage`):

- `role:<credential id>`: `primary`, `overage_fallback`, or `disabled`. A credential with no entry is `primary` once the `legacy-import` marker exists, and `disabled` before that, because it may be an imported key whose role the import has not saved yet; `readAccounts()` logs `Go credentials without a role stay disabled until the 1.x account import completes` once per process in that case. Any other stored value is read as `disabled` and logged as `invalid account role`;
- `legacy-import`: the 1.x import marker, `{ version: 1, completedAt }`;
- `legacy-import-prior-active`: `{ id }`, the credential that was active before the 1.x import first added a key (`null` when no stored credential was active; see [1.x import](#1x-import)). The import deletes it after completing.

The plugin re-reads the credentials on `credential.updated` and `credential.switched` events for `opencode-go` (and on `credential.updated` events that name no integration), and at each RPC call. Reads run one at a time; requests that arrive during a read collapse into one more read. A new credential joins the pool for the next attempt, a removed one is dropped immediately, and a role written through the RPC applies to the next attempt. A read fails when the listing fails or when any one member's key or stored role cannot be read (logged as `Go credential or role could not be read`), because a partial listing would drop that member's state. The plugin then suspends the pool and, when the previous read succeeded, logs `rotation inactive` ("OpenCode Go connections could not be listed"); repeated failures are not logged again until a read has succeeded. While suspended, requests keep OpenCode's own credential, so a key the plugin can no longer confirm is never reused, and a credential that may still exist is not treated as removed. Members keep their blocks and cooldowns and connections keep their `needs_auth` status. While the pool is suspended, the `http.request` and `experimental.ws.handshake` hooks start a background read at most once every 10 seconds, without waiting for it. The next successful read reconciles the pool and resumes rotation; until then the RPC methods report "Could not list OpenCode Go credentials." When the pool has no account that is not disabled, the plugin logs `rotation inactive` ("no enabled OpenCode Go key credentials") and the hooks leave requests alone.

The plugin never activates a credential while rotating, so OpenCode's active credential stays what the user chose. When a key is rejected (HTTP 401, or a body that reports an invalid key or failed authentication), the plugin calls `ctx.integration.connection.status()` with status `needs_auth` and the message "OpenCode Go rejected this API key. Add a new key in OpenCode's provider settings, then remove this one.", because OpenCode cannot change a stored credential's key, so OpenCode's own provider UI shows the state. It clears that status when a request with the key succeeds, or when the credential leaves the pool or its key changes. OpenCode keeps connection statuses in memory only, so a server restart clears them. It keeps them per location, so the plugin records, for each credential, every location (plugin context) that set the status or found it during a read, and a clear is written in each of them. Status writes run in order without delaying a request, and a failed write is logged as `Go connection status update failed`.

Log entries name labels, credential ids, and reasons but never a key or an unrecognised error message. That covers `ctx.integration.get()` too, because the host decodes stored credential values while listing them, so its errors can quote a key.

### 1.x import

`importLegacyAccounts()` in `legacy-import.ts` moves the 1.x account file, `~/.config/opencode/opencode-go-accounts.json`, into OpenCode's credential store once. Setup runs it before the first credential read. Concurrent calls in one process share one run.

1. It returns at once, without a log entry, when the `legacy-import` marker exists. The setup host check already guarantees `ctx.integration.connect.key` and `ctx.credential.activate`.
2. It reads the file without a lock. A missing file, or one with no accounts, records the marker and ends the import. A file that cannot be read, is not JSON, or is not an object with an `accounts` array of objects holding a string `apiKey` fails the import; nothing is created.
3. When the provider owner check from [Credential authorization](#credential-authorization) fails, it returns `unsupported`.
4. It takes the 1.x lock, `opencode-go-accounts.json.lock`, created exclusively, waiting up to two seconds. A lock file is stale when its modification time is more than 30 seconds old and its owner is not shown to be running. Such an old lock that cannot be read, records no valid process id, or records this OpenCode process's own id (runs within one process are already serialized) counts as abandoned. For any other process id, the plugin sends signal 0; the owner counts as running only when that succeeds or is refused for permission (`EPERM`). A stale lock is removed once, with a log entry, and the wait continues. Any other lock still held at the deadline returns `busy` with the message "the legacy account file `<path>` is locked by an OpenCode 1.x edit or another OpenCode 2 import; if you have confirmed that process has stopped, delete `<path>`.lock". Under the lock it checks the marker and reads the file again.
5. Accounts are read with the 1.x rules: a role other than `overage_fallback` is `primary`, and an account that is not enabled is `disabled`. Duplicate keys merge into one, with the strongest role (`primary`, then `overage_fallback`, then `disabled`) and the first non-empty label. A label that contains any key in the file is dropped. Each account keeps the 1-based position of its first entry in the file, and messages name accounts only by that position.
6. For each key, it compares the trimmed value with the keys of the listed pool members. Every credential that already holds the key gets the file's role, unless a role is stored for it. Otherwise it calls `ctx.integration.connect.key()` with the key and label, lists again, and requires exactly one member with that key before storing its role. An account without a label gets OpenCode's default name for a new key.
7. Before the first `connect.key()` call of the import, in whichever run that happens, it saves `{ id }` under `legacy-import-prior-active`: the active credential id, or `null` when the active connection is not a stored credential. Any stored credential of the integration counts, including a sign-in or a shared identity that is not a pool member. Later runs keep the saved value. Because `connect.key()` activates each credential it adds, the active credential may be an imported key while the import is incomplete.
8. Any failure logs `legacy account import failed`, leaves the marker unwritten, and keeps credentials already created; the next plugin load resumes, matching them as existing keys. A failed run does not restore the active credential, so a key it added may stay active until a later run completes the import.
9. When every key is matched, it writes the marker. If `legacy-import-prior-active` exists, meaning some run added a key, it then settles the active credential once. It acts only while the active credential holds a key from the file, so a credential the user chose outside the import stays active, while a user's activation of an imported key during an incomplete import is undone. It activates the saved credential if it is still listed for the integration. When the saved value is `null` or the saved credential is gone, it activates the first credential, in file order, that holds a file key and has role `primary`. With no such credential, the last key the import added stays active; the pool still never selects a `disabled` key. A failure here is logged as `legacy account import could not restore the active credential`; the import stays complete and does not try again. Finally it deletes `legacy-import-prior-active` and logs `legacy accounts imported`. If no run ever added a key, the active credential is not touched.

The importer logs every outcome itself: `legacy accounts imported`, `legacy account import found nothing to import`, `legacy account import postponed`, `legacy account import unsupported`, and `legacy account import failed`. An import that already completed logs nothing. The 1.x file is never written.

---

## Credential Authorization

OpenCode 2 lets a provider be rebound to another integration, for example an OpenCode Console one with its own gateway and organization headers, and it can rebind between the moment a request is prepared and the moment the transport hook runs. The pool's personal keys must never reach another integration's gateway, so every credential write passes one authorization boundary (`createAuthorization()` in `v2.ts`) that reads the provider with `ctx.provider.get("opencode-go")` and checks two things:

1. **Owner.** The provider's `integrationID` is absent or `opencode-go`. A custom base URL on the Go integration is still the pool's.
2. **Destination.** The URL the request is about to reach lies under a base URL that OpenCode's current configuration gives Go: the provider's `settings.baseURL`, then, only when that does not match, the selected variant's or the model's `settings.baseURL` from the public model list (`ctx.model.list()`, which already merges the catalog with the user's overrides). The plugin carries no list of Go endpoints of its own, and it does not rebuild the host's model resolution. `destination.ts` compares the exact origin (scheme, host and port, with `https`/`wss` and `http`/`ws` treated as the same origin, so a `ws` request to an `https` base is a downgrade and is refused) and a path equal to the base's or below it on a segment boundary. Queries and fragments never widen the match, and `..` segments are resolved before comparing. A base URL still containing an unexpanded `${...}` variable matches nothing.

After the model-list lookup, the provider owner and base URL are reread; model URLs come from that lookup. Authorization runs again after the advisory lookup, the last wait before a key is written, so the write follows the check synchronously. JavaScript cannot make the host's state and the write atomic, so the guarantee is the concrete one: the key is written only onto a URL that the configuration read just before the write names.

When the check fails the hook leaves the request and the retry decision to the host, and the log records `rotation inactive` once per change. Reasons name an origin and never a path, query or configured value. A reroute that no public configuration describes, such as a `model.request` hook that changes the base URL, cannot be told apart from a foreign gateway and is refused too. The check without a destination (retry decisions) is the owner check alone. `ctx.model.list` is optional: without it only the provider's base URL can authorize. The plugin never changes the host's integration binding.

---

## Session Hooks

### Session scope

Hooks receive no cancellation signal, and the plugin does not rely on a request's own `signal` to learn that the user interrupted. The transport therefore keeps one scope per session for what must not outlive an execution: the WebSocket exchange in flight, the agent loop's retry chain (see Retry), and an abort controller for the advisory lookup wait. `session.execution.succeeded`, `.failed`, `.interrupted`, and `session.deleted` events end a scope: its exchange and chain are dropped and its wait is abandoned (the lookup itself is shared through the pool and keeps running for other requests). After every wait in a hook (authorization, the advisory lookup, response classification) the hook checks that its scope is still alive before it touches session state, rewrites a credential, registers a lease or exchange, or records a failure. An attempt whose session ended while it waited therefore leaves the host's request unchanged and registers nothing. Ending a scope says nothing about requests already on the wire: the plugin does not claim they were cancelled or settled, and a response that arrives later still settles the pool, because pool settlements are account facts, while the ended chain is not written. Requests without a scope (an auxiliary request that arrives before any agent-loop request of its session) are bounded by the pool's lifetime instead.

### HTTP

`http.request` takes a lease after the authorization above, replaces the existing `Authorization: Bearer` or `x-api-key` value with the lease's key, and remembers the lease in a `WeakMap` keyed by the request object. Requests without a credential header are left alone. `http.response` looks up the final request object, checks that it still carries the lease's key, and settles once: success for a 2xx (the body is not cloned), otherwise the classifier's verdict. If the request object changed or another hook changed the credential, nothing is settled; the plugin never guesses which account produced a response.

### WebSocket

The host serializes WebSocket exchanges per session, so the transport keeps one exchange per session. `experimental.ws.handshake` takes a lease and replaces the credential header; a changed key makes OpenCode open a new socket. Frames are observed, never rewritten. `response.created` records the response id; a `response.completed` with the same id settles success. `error` and `response.failed` frames are classified and settled. Malformed, incomplete, cancelled, or disconnected exchanges settle nothing. When an exchange falls back to HTTP, the next `http.request` of the same kind abandons it.

### Retry

The `retry` hook classifies the host's decoded error (status and response body; a WebSocket `response.failed` frame is unwrapped to its nested error, as on the receive path). The event names neither the request nor its kind, so the hook relies on a per-session record of the agent loop (`primary` and `compaction` requests; the host runs them one at a time per session):

- the credential failure class (`auth` or `quota`) of the latest attempt, cleared when the next attempt starts and consumed by the retry hook;
- the credential ids this retry chain has failed with.

Both are recorded from the attempt's own lease whenever the response or frame is classified as an auth or quota failure, whatever the pool then did with it. The pool may refuse or only partly apply the penalty because a concurrent auxiliary request (for example a title) already advanced the account's availability generation; that decides what the *pool* believes about the account, but the agent loop's attempt still failed with that account and must not be sent back to it. The pool's shared availability rules are unchanged by this.

The chain's next attempts skip its failed accounts; auxiliary requests (`title`, `generate`) never do, and their successes never clear the chain. An agent-loop success, a retry decision that ends the pass (below), or the end of the session clears it.

For an auth or quota failure the hook decides among the accounts that are available and not in the chain's set:

| Situation | Decision |
|---|---|
| One is available, and the latest attempt recorded a failure of the event's class | retry immediately |
| One is available, no matching record (an unattributed or auxiliary failure, or another class) | the host's decision |
| None, but accounts remain available globally (the chain has failed with all of them) | the host's decision, bounded by its attempt limit; the pass restarts with every account eligible |
| None available, some cooling | retry when the earliest cooldown ends; the pass restarts then |
| None available, every account blocked | no retry |

Overloads, unknown 429s, and failures it could not attribute keep the host's decision; they never create a synthetic retry. A globally blocked account is never reached through the local set. OpenCode's attempt limit always applies, and when the host ends a turn without consulting the hook the session-end event drops the chain.

### Accepted bounded adaptation

Promise hooks receive no cancellation signal, so the transport never waits inside a hook for a cooldown. When every account is cooling, `http.request` probes the sticky account (skipping the chain's failed accounts while another account that is not disabled exists) immediately and the retry hook's delay carries the wait. The only bounded waits inside hooks are the advisory usage lookup (750 ms, ended early when the session ends), the provider and model lookups, and response classification (1 s). The order inside a hook is: authorize, advisory lookup when only an overage account is usable, authorize again, then, with no wait in between, claim the lease, write the credential and register the attempt. The host's retry budget is accepted as it is: its attempt limit and delay schedule bound how often a chain retries, including when every account has failed the chain.

### Coverage

Session hooks cover the agent loop, compaction, title generation, and `session.generate`. Title and `session.generate` requests get an account and are attributed, but they do not go through the session retry decision. `ctx.generate.text` runs outside sessions and is not covered.

### Replay data across accounts

OpenCode records the active credential on each session step. The plugin swaps keys per request and leaves the active credential alone, so provider-side replay data produced by one account (encrypted reasoning, item ids) may be sent with another account's key. If that causes HTTP 400 responses, report it to OpenCode.

---

## Account Management

The `/go-accounts` and `/go-usage` TUI commands call the plugin's RPC through `context.client.rpc(GoAccountsRpc)`, which also works for remote clients. `GoAccountsRpc` in `rpc.ts` has three methods:

- `list` returns the pool accounts with `id` (the credential id), `label`, `role`, a masked `keyHint`, and `active` (OpenCode's active credential);
- `setRole` checks that the id is a current pool member, writes its role to plugin storage, and re-reads whichever shared pool is current, so a role saved while the last location closes applies to the pool a reopened OpenCode creates;
- `usage` returns the quota report.

Adding, removing, and renaming keys belongs to OpenCode's provider settings. Summaries carry a masked key hint and never the key; error messages never contain a key.

---

## Storage

| Data | Owner | Where |
|---|---|---|
| Go API keys, labels, active credential, needs-sign-in state | OpenCode | OpenCode's credential store |
| Roles, under `role:<credential id>` | the plugin | OpenCode's plugin storage (`ctx.storage`) |
| 1.x import marker, under `legacy-import`, and the credential active before the import first added a key, under `legacy-import-prior-active` until completion | the plugin | OpenCode's plugin storage |
| Log | the plugin | `~/.config/opencode/oc-go-multi-auth.log` |

The 1.x files `opencode-go-accounts.json` and `opencode-go-rotation.json` are not written. The 1.x import reads the account file and takes its lock file until the import completes. It removes a lock file only when the file is more than 30 seconds old and its owner is not shown to be running.

---

## Security Considerations

- **Keys are stored by OpenCode,** in its credential store. The plugin stores no key; its plugin storage holds only roles, the import marker, and, while an import is unfinished, the id of the credential that was active before it.
- **Keys stay out of output.** RPC results, TUI dialogs, toasts, and logs never contain a key. RPC results and the TUI show labels and `...abcd` hints; logs name credential ids.
- **Independent network calls** go to `GET https://opencode.ai/zen/go/v1/usage` with an account's bearer key: `/go-usage` lists every pool account and queries each account that is not disabled (disabled accounts appear as `not queried`), and the automatic advisory lookup queries only cooling primary accounts.
- **Plugin API dependency** is the optional peer `@opencode/plugin` (`>=2.6.3 <3`). The package has no runtime dependency on OpenCode or Effect.
