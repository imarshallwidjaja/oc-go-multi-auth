# Credential and Quota Failover

The plugin attaches to OpenCode's `opencode-go` provider and keeps one working Go credential sticky during a live OpenCode process. It reacts to provider responses and account preference roles. There is no dashboard quota scrape or per-request round robin.

OpenCode sends every request itself, through its stock `opencode-go` provider and transport, and retries failed model calls with its own bounded schedule. The plugin does not replay requests. It chooses the account for each attempt, attributes the outcome, and adjusts OpenCode's retry decision (see [Retries in OpenCode](#retries-in-opencode)).

## Account Roles

Each account has a preference role:

| Role | Meaning |
|---|---|
| `primary` | Prefer this account whenever it is available (default) |
| `overage_fallback` | Use only when no primary is available — for accounts with paid overages enabled |
| `disabled` | The plugin never chooses this key; it stays stored in OpenCode. While rotation is paused or inactive, OpenCode still sends its own active credential, even a disabled one; see [Roles](./account-management.md#roles) |

Set roles with `/go-accounts`. Leave ordinary accounts as `primary`. A role change applies to the next request.

## Sticky Selection

At process start, the plugin uses OpenCode's active `opencode-go` credential as the initial sticky account when it is a pool account whose role is not `disabled`. Otherwise, for example when the active connection comes from an environment variable, the sticky account is the first `primary` in credential-id order, or the first account that is not disabled. Switching to an enabled pool account in OpenCode makes it the starting account for the next request; an available primary still takes precedence over an overage fallback, and switching to a `disabled` account changes nothing. The plugin never changes OpenCode's active credential itself.

Selection walks the pool as a ring in credential-id order, starting at the sticky account. OpenCode creates credential ids in ascending order, so the ring follows the order in which the keys were stored; renaming a key or switching the active credential does not reorder it.

Successful ordinary requests continue to use the sticky account when it remains the preferred available choice. When a different account succeeds, it becomes sticky for later requests in the same process. Nothing about the sticky account is persisted; the next process starts from OpenCode's active credential again.

## Preference Demotion

On every request, the plugin prefers an available `primary` over an available `overage_fallback`. An account is available when its role is not `disabled`, it is not auth-blocked, and its cooldown has finished. If sticky is currently an overage fallback and any primary is available, the request uses that primary, which becomes sticky when it succeeds.

While all primaries are cooling or blocked, requests use the overage fallback. Before an overage attempt, the plugin may make a short advisory usage lookup against cooling primaries; uncertain or rate-limited guidance keeps the overage path. As soon as a primary becomes available again, the next request moves off overage to that primary. That keeps paid overages as a last resort without relying on a new OpenCode session.

## Rotatable Responses

The plugin blocks the current credential for the rest of the process and rotates for:

- HTTP 401 Unauthorized
- HTTP 402 Payment Required
- clear invalid or revoked API key signals
- clear authentication failures
- clear model entitlement or access failures
- the OpenCode Go message `An active OpenCode Go subscription is required to use Go models.`, which blocks that account even when the provider wraps it in a 5xx response or an `Upstream request failed:` prefix

For HTTP 401 and for a body that reports an invalid key or failed authentication, the plugin also sets the connection's status in OpenCode to `needs_auth` with the message "OpenCode Go rejected this API key. Add a new key in OpenCode's provider settings, then remove this one." The other cases above block the key without changing its status.

The plugin applies a temporary cooldown and rotates for clear quota, rate-limit, or usage-limit signals. The default cooldown is 60 seconds. After the body or a structured discriminator establishes one of those conditions, a positive numeric-seconds or future HTTP-date `Retry-After` value sets the cooldown instead, capped at 10 minutes. Malformed, zero, or past values use the default cooldown.

For non-success responses, the plugin incrementally inspects a clone of a text or JSON body for at most 64 KiB and one second. A 429 without a content type is inspected as bounded plain text. Plain text rotates only on terminal phrases. JSON rotates only when top-level `code`/`type`, nested `error.code`/`error.type`, or selected error message fields identify a credential-scoped condition such as:

- rate limit or usage limit
- quota exhaustion
- invalid or incorrect API key
- authentication failure
- model entitlement or access failure

An explicit overload, capacity, or engine-overloaded signal on a 429 takes precedence over `Retry-After`: the plugin leaves that response to OpenCode without rotating or penalizing the account. Unknown, bare, and otherwise unclassifiable 429 responses are handled the same conservative way, even when they include `Retry-After`.

OpenCode always receives the provider's original response. The plugin does not replace the provider's status and details with a synthetic error.

The following do not rotate credentials:

- bare 5xx responses without a credential-scoped signal (the Go subscription message above is such a signal)
- validation failures
- network exceptions and aborts
- bodies declared over 64 KiB, or bodies that reach 64 KiB without a decisive signal
- binary or otherwise unclassifiable error bodies
- bodies that reach the inspection deadline without a decisive signal
- non-401/402/429 SSE responses
- any successful 2xx response
- 429 overload or capacity responses
- unknown or bare 429 responses

HTTP 401 and 402 are classified before content type, so they rotate even when the response declares `text/event-stream`. A 429 SSE response is not inspected, and `Retry-After` alone does not make it rotatable.

## Blocks and Cooldowns

Auth blocks and cooldown deadlines exist only in the live plugin process and are never persisted. A cooldown expires at its deadline, automatically making the account available again. Restarting the server process clears every block and cooldown. Blocks and cooldowns belong to a credential id and its key: a role change or rename keeps them, while removing the credential, or any change to its stored key, drops them. A failed credential read keeps them too: rotation pauses and requests use OpenCode's own credential until a read succeeds, then rotation resumes with every account's state intact. While paused, OpenCode Go requests start another read in the background at most once every 10 seconds.

The plugin clears the `needs_auth` status it set when the credential is removed or its stored key changes, and when a request with that key succeeds. OpenCode keeps these statuses only for the running process, so a server restart clears them along with the blocks. OpenCode keeps connection statuses per location, so the clear is written in every location where the plugin set or found the status. A success on a blocked key, which happens only when every usable account is blocked and the plugin probes the sticky key, clears the status but keeps the block for ordinary selection.

## Concurrency

Successful requests are not globally serialized. Each request receives an increasing generation at start, and each attempt captures its account's availability generation. An accepted success or penalty must still match that account generation and then advances it, so stale successes and penalties cannot overwrite newer cooldown, block, or success state. Auth blocks take precedence over stale quota responses.

Every accepted success also records its request generation, including success on the current sticky account. Only a success newer than the last accepted success may change the sticky account. An older success still returns to its caller but cannot steal stickiness after a newer request succeeds.

## Advisory Usage at Overage Crossing

The plugin does not poll usage, estimate tokens, or probe on every request. The only independent usage lookup happens when the only usable choice is an `overage_fallback` account and some primaries are cooling.

At that boundary it concurrently queries `GET https://opencode.ai/zen/go/v1/usage` for primaries that are not disabled, not blocked, and currently cooling. The lookup is bounded to 750 ms and its result is cached for 5 seconds. A strictly valid 200 payload whose rolling, weekly, and monthly windows are all `ok` permits one advisory attempt of such a primary. Any `rate-limited` window makes that candidate ineligible. Timeout, network failure, non-200, or malformed or oversized JSON fail open to the overage path and do not change account state.

Usage data never changes blocked, cooldown, sticky, or role state by itself. The advisory attempt uses the same success and response-classification path as any other attempt. Lookups are process-local, generation-scoped, and fail open; they are not scheduled from `resetsAt`.

A cooling primary is offered through the advisory lookup once per cooldown: after an advisory attempt on it, OpenCode's next retries use the overage account, including new requests, until the primary's cooldown ends or it succeeds. After that it is an ordinary candidate again, and a later cooldown earns another advisory attempt. After the lookup the plugin claims the chosen account in one synchronous step that re-checks it (still available, not excluded, and for an advisory primary unchanged since the lookup and not already offered), and picks again if it was blocked, cooled, or taken by another attempt in the meantime. Two attempts sharing one lookup therefore never both take the same cooling primary.

To inspect pool-account quota windows, run `/go-usage` in OpenCode. It lists every pool account and queries the same endpoint for each account that is not disabled; disabled accounts appear as `not queried`. The automatic advisory lookup queries only cooling primary accounts. That response is percent-used for the rolling (5-hour), weekly, and monthly windows; it does not currently include remaining dollars (OpenCode issue #44189).

## Retries in OpenCode

**Choosing an account.** Each HTTP request and each WebSocket handshake takes a lease from the shared pool, using the preference and advisory-usage rules above, and replaces the existing credential header with that account's key. There is no per-session account: consecutive attempts may use different accounts as availability changes. An agent-loop retry chain additionally skips the accounts its own earlier attempts failed with (see Steering retries); title and other auxiliary requests do not.

**Attributing outcomes.** An HTTP response settles against the lease of the request object that carried it, provided the request still carries that key. A 2xx settles success without cloning the body; other statuses go through the bounded classifier on a clone, so OpenCode still receives the original stream. A WebSocket exchange settles success on `response.completed` for the response id seen in `response.created`, and settles a penalty for classified `error` or `response.failed` frames. A `response.failed` frame settles only for the response id that `response.created` announced. Malformed frames, `response.incomplete`, cancellations, disconnects, exchanges abandoned by an HTTP fallback, and exchanges whose session ended settle nothing. When correlation is lost, the plugin applies no penalty rather than guess.

When two attempts share an account, the first failure records the penalty and the second is attributed to the same account without changing it. A failure that arrives after a newer outcome replaced the account's state, such as a title request's success, leaves the account's shared state alone; the agent loop's own attempt still failed with that account, so its retry is steered away from it.

**Steering retries.** The `retry` hook classifies OpenCode's decoded error from its status and response body:

| Situation | Decision |
|---|---|
| Auth or quota failure of the session's latest agent-loop attempt (same class as the event), an account that chain has not failed with is available | retry immediately |
| Auth or quota failure, no matching record (including a title or other auxiliary request's failure, or an earlier turn's), such an account available | OpenCode's decision |
| Auth or quota failure, the chain has failed with every account that is available | OpenCode's decision, and the next attempt may use any available account again |
| Auth or quota failure, every remaining account cooling | retry when the earliest cooldown ends |
| Auth or quota failure, every account blocked | no retry |
| Overload, unknown 429, anything else | OpenCode's decision |

OpenCode's maximum attempt count always applies. The plugin records the failure and the failed account when the response or frame arrives, whether or not a concurrent request had already changed that account's shared state. That keeps a quota failure on the main request from being lost when a title request succeeded on the same account first, and it keeps a retry chain from ping-ponging back to an account it just failed with. The record of the latest failure is cleared when the next agent-loop attempt starts, so a failure left over from a turn that ran out of attempts never steers a later turn. The failed-account set ends with an agent-loop success, a decision above that ends the pass, or the session's end event. A WebSocket `response.failed` frame is classified from its nested error, so quota failures that arrive that way are retried like HTTP ones.

**Pool changes during a session.** A key removed in OpenCode, or set to `disabled`, is not offered to any later attempt, including the next attempt of a running retry chain. A key added in OpenCode is offered to the next attempt. A response that arrives for a request whose credential was removed, or whose key was replaced, while it was in flight settles nothing.

**Providers and destinations bound elsewhere.** If OpenCode has rebound `opencode-go` to another integration (for example a Console one), the hooks do nothing: no key is substituted, no outcome is attributed, and the retry decision stays with OpenCode. The same holds for a single request whose URL is not under a base URL OpenCode's current configuration gives Go (the provider's, or the selected model's or variant's), such as a request prepared for a Console gateway just before a rebind back to Go. The log records `rotation inactive` with the reason, naming only the destination's origin. See [Credential authorization](./architecture.md#credential-authorization).

**No waiting inside hooks.** OpenCode's Promise hooks have no cancellation signal, so the plugin never waits for a cooldown inside one. When every account is cooling, the next request probes the sticky account immediately and the retry delay carries the wait. Hooks wait only for the provider and model lookups, the advisory usage lookup (at most 750 ms, abandoned when the session's execution ends) and body classification (at most one second). After each wait a hook checks that its session is still running before it rewrites a credential or records state, so an attempt whose session ended meanwhile is left as the host built it.

**Coverage.** Agent-loop and compaction requests use the full flow above. Title generation and `session.generate` requests get an account and settle outcomes but are not retried through the session retry hook. Stateless `ctx.generate.text` calls run outside sessions, so the session hooks do not see them and they get no account rotation.

**Replay data across accounts.** OpenCode records the active credential on each session step, while the plugin swaps keys per request. Provider-side replay data that one account produced, such as encrypted reasoning or item ids, may therefore be replayed to another account. If that causes HTTP 400 responses, report it to OpenCode.
