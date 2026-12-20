import type { Plugin } from "@opencode/plugin"
import { createRoleStore, readAccounts, summarize, type CredentialConnection, type RoleStore } from "./accounts.js"
import { importLegacyAccounts } from "./legacy-import.js"
import { log } from "./logger.js"
import { PROVIDER_ID } from "./opencode.js"
import { createAccountPool } from "./pool.js"
import { GoAccountsRpc } from "./rpc.js"
import { isAccountRole } from "./types.js"
import { collectAccountUsage } from "./usage.js"
import { baseURLOf, endpointWithin, isUnresolved, originOf, parseEndpoint } from "./destination.js"
import { createV2Transport, type Destination, type V2Transport } from "./v2-transport.js"

type Context = Plugin.Context
type Registration = { dispose(): Promise<void> }
const SUPPORTED_RANGE = ">=2.6.3 <3"
// OpenCode cannot change a stored credential's key, so the fix is a new credential.
const AUTH_MESSAGE = "OpenCode Go rejected this API key. Add a new key in OpenCode's provider settings, then remove this one."
/** While listing fails, requests start another listing at most this often. */
const HEAL_INTERVAL_MS = 10_000

function hostSupport(ctx: Context) {
  const version = ctx.app?.version
  const match = typeof version === "string" ? /^(\d+)\.(\d+)\.(\d+)/.exec(version) : null
  // Development builds report 0.0.0-*; check their capabilities only.
  if (match && match[1] !== "0") {
    const [major, minor, patch] = match.slice(1).map(Number)
    if (major !== 2 || minor < 6 || (minor === 6 && patch < 3)) return `OpenCode ${version}`
  }
  const required = [
    ctx.session?.hook, ctx.rpc?.register, ctx.provider?.get, ctx.event?.subscribe,
    ctx.integration?.get, ctx.integration?.connection?.active, ctx.integration?.connection?.resolve,
    ctx.integration?.connection?.status, ctx.integration?.connect?.key, ctx.credential?.activate,
    ctx.storage?.get, ctx.storage?.set,
  ]
  if (required.some((method) => typeof method !== "function")) return "missing plugin APIs"
}

type ProviderInfo = Awaited<ReturnType<Context["provider"]["get"]>>["data"]
type ModelListing = Awaited<ReturnType<Context["model"]["list"]>>["data"]

/**
 * Finds the base URLs the host's Go configuration gives a model: its selected
 * variant's, then its own. Reads the public model list, which already merges
 * the catalog with the user's overrides.
 */
async function modelBaseURLs(ctx: Context, model: Destination["model"]) {
  if (typeof ctx.model?.list !== "function") return []
  const listing: ModelListing = (await ctx.model.list()).data
  const info = listing.find((candidate) => candidate.providerID === model.providerID && candidate.id === model.id)
  if (!info) return []
  const variant = model.variant === undefined ? undefined : info.variants.find((candidate) => candidate.id === model.variant)
  return [baseURLOf(variant?.settings), baseURLOf(info.settings)].filter((value): value is string => value !== undefined)
}

/**
 * Explains why a request's destination is not one the host configured for
 * OpenCode Go, or returns undefined when it is. Messages carry origins only,
 * never paths, queries, or values that could hold secrets.
 */
async function destinationReason(ctx: Context, provider: ProviderInfo, destination: Destination) {
  const target = parseEndpoint(destination.url)
  const origin = originOf(destination.url) ?? "an unreadable URL"
  if (!target) return `OpenCode Go's request destination (${origin}) is not a plain http(s) or ws(s) URL.`
  let unresolved = false
  let configured = false
  const matches = (base: string | undefined) => {
    if (base === undefined) return false
    configured = true
    const endpoint = parseEndpoint(base)
    if (!endpoint) unresolved ||= isUnresolved(base)
    return endpoint !== undefined && endpointWithin(endpoint, target)
  }
  const providerBase = baseURLOf(provider.settings)
  if (matches(providerBase)) return
  // The model or its selected variant may carry its own base URL.
  const bases = await modelBaseURLs(ctx, destination.model)
  // The model list was read after the provider; both must still describe the same configuration.
  const current = (await ctx.provider.get({ providerID: PROVIDER_ID })).data
  if (String(current.integrationID ?? current.id) !== PROVIDER_ID || baseURLOf(current.settings) !== providerBase) {
    return "OpenCode Go's configuration changed while its request destination was checked."
  }
  if (bases.some(matches)) return
  if (unresolved) {
    return `A base URL configured for OpenCode Go contains an unresolved \${...} variable, so the request to ${origin} cannot be matched to it.`
  }
  if (!configured) {
    return `OpenCode Go has no base URL configured for ${destination.model.id}, so the request to ${origin} cannot be matched to it.`
  }
  return `The request to ${origin} is not under a base URL configured for OpenCode Go (${destination.model.id}); rotation does not follow routing set by model request hooks.`
}

/**
 * Decides whether the pool may carry opencode-go requests. A provider rebound
 * to another integration, such as a Console one, belongs to that integration:
 * the pool's personal keys must never reach its gateway. Given a destination it
 * also requires the request to go where the host's current Go configuration
 * sends it, because a request prepared for one integration's gateway can
 * outlive a rebind. The host is read at every call because a reload can change
 * either at any time.
 */
function createAuthorization(ctx: Context) {
  let reported: string | undefined
  /** Returns why the pool must stay out, or undefined when it may carry the request. */
  return async (destination?: Destination) => {
    let reason: string | undefined
    try {
      const { data } = await ctx.provider.get({ providerID: PROVIDER_ID })
      const owner = String(data.integrationID ?? data.id)
      if (owner !== PROVIDER_ID) {
        reason = `OpenCode Go is bound to the "${owner}" integration, which account rotation does not support.`
      } else if (destination) {
        reason = await destinationReason(ctx, data, destination)
      }
    } catch {
      reason = "OpenCode Go could not be inspected."
    }
    if (reason !== reported) {
      reported = reason
      if (reason) log("warn", "rotation inactive", { reason })
    }
    return reason
  }
}

// Locations share credential state and one serialized refresh queue. Provider
// authorization and transport attribution remain local to each instance. The
// host keeps connection statuses per location, so each needs_auth report is
// remembered with the location (plugin context) that received it. A location
// that cleans up is forgotten: nothing it started later touches shared state.
function createRotation() {
  const pool = createAccountPool()
  const live = new Map<Context, RoleStore>()
  let lastHeal = -Infinity
  let connections = new Map<string, CredentialConnection>()
  const flagged = new Map<string, Set<Context>>()
  let writes = Promise.resolve()
  let queued: Context | undefined
  let running: Promise<boolean> | undefined
  let inactive: boolean | undefined

  function write(ctx: Context, connection: CredentialConnection, needsAuth: boolean) {
    // Keep a later clear behind any pending report without delaying a model request.
    writes = writes.then(() => ctx.integration.connection.status({
      integrationID: PROVIDER_ID, connection,
      status: needsAuth ? { status: "needs_auth", message: AUTH_MESSAGE } : undefined,
    })).catch(() => { log("warn", "Go connection status update failed", { id: connection.id }) })
  }

  function flag(ctx: Context, id: string) {
    const holders = flagged.get(id)
    if (holders) holders.add(ctx)
    else flagged.set(id, new Set([ctx]))
  }

  /** Reports needs_auth in `ctx`'s location, or clears it in every location that has it. */
  function status(ctx: Context, id: string, needsAuth: boolean) {
    const connection = connections.get(id)
    if (!connection) return
    if (needsAuth) {
      flag(ctx, id)
      write(ctx, connection, true)
      return
    }
    const holders = flagged.get(id)
    if (!holders) return
    flagged.delete(id)
    for (const holder of holders) write(holder, connection, false)
  }

  /** Hands a pending refresh to a location that is still live, if any. */
  function requeue() {
    queued = live.keys().next().value
  }

  async function refreshOnce(ctx: Context) {
    let listing
    try {
      listing = await readAccounts(ctx, live.get(ctx)!)
    } catch {}
    if (pool.signal.aborted) return false
    if (!live.has(ctx)) {
      // The location cleaned up while it listed: its outcome, failed or not, is discarded.
      if (!queued) requeue()
      return false
    }
    if (!listing) {
      // Reported when listing starts failing, not at every retry.
      if (!pool.suspended) log("warn", "rotation inactive", { reason: "OpenCode Go connections could not be listed" })
      // A failed listing cannot authorize reuse of a listed key, nor prove one was removed:
      // stop selecting but keep every key's state and status until a listing succeeds.
      pool.suspend()
      return false
    }
    const removed = pool.reconcile(listing.accounts, listing.activeId)
    for (const { id } of removed) status(ctx, id, false)
    connections = listing.connections
    for (const [id, connection] of connections) {
      if (connection.status?.message === AUTH_MESSAGE) flag(ctx, id)
    }
    if (!pool.enabled && !inactive) {
      log("warn", "rotation inactive", { reason: "no enabled OpenCode Go key credentials" })
    }
    inactive = !pool.enabled
    return true
  }

  async function drain() {
    let ok = false
    try {
      while (queued && !pool.signal.aborted) {
        const ctx = queued
        queued = undefined
        ok = await refreshOnce(ctx)
      }
      return ok
    } finally {
      running = undefined
    }
  }

  /**
   * Queues a listing. One requested by a location that has cleaned up, such as
   * after a role edit it started, still runs through a live location.
   */
  function refresh(ctx: Context) {
    if (live.has(ctx)) queued = ctx
    else requeue()
    if (!queued) return running ?? Promise.resolve(false)
    return running ??= drain()
  }

  return {
    pool, status, refresh,
    get users() { return live.size },
    join(ctx: Context, roles: RoleStore) { live.set(ctx, roles) },
    /** Drops a location that is going away: its statuses and queued refresh are no longer its own. */
    forget(ctx: Context) {
      live.delete(ctx)
      for (const [id, holders] of flagged) {
        holders.delete(ctx)
        if (holders.size === 0) flagged.delete(id)
      }
      if (queued === ctx) requeue()
    },
    /** While listing fails, starts another listing in the background, at most every HEAL_INTERVAL_MS. */
    heal(ctx: Context) {
      if (!pool.suspended || Date.now() - lastHeal < HEAL_INTERVAL_MS) return
      lastHeal = Date.now()
      void refresh(ctx)
    },
    async dispose() {
      pool.dispose()
      await Promise.all([running, writes])
    },
  }
}

type Rotation = ReturnType<typeof createRotation>
let shared: Rotation | undefined

function registerRpc(ctx: Context, rotation: Rotation, roles: RoleStore) {
  const { pool } = rotation
  const refresh = () => rotation.refresh(ctx)
  const unavailable = "Could not list OpenCode Go credentials."
  const missing = "That account no longer exists. Reopen the account list."
  return ctx.rpc.register(GoAccountsRpc, {
    list: async (_, context) => {
      if (!await refresh()) return context.error("rejected", unavailable, {})
      return { accounts: [...pool.members.values()].map((account) => summarize(account, pool.activeId)) }
    },
    setRole: async (input, context) => {
      if (!input || typeof input !== "object" || !("id" in input) || typeof input.id !== "string"
        || !("role" in input) || !isAccountRole(input.role)) {
        return context.error("rejected", "Choose a Go account and a valid role.", {})
      }
      const { id, role } = input
      if (!await refresh()) return context.error("rejected", unavailable, {})
      if (!pool.members.has(id)) return context.error("rejected", missing, {})
      try {
        await roles.set(id, role)
      } catch {
        return context.error("rejected", "Could not save the account role.", {})
      }
      // The last location may have cleaned up during the write and a new one replaced the
      // shared pool; the role must reach whichever pool is current.
      const current = shared ?? rotation
      if (!await current.refresh(ctx)) return context.error("rejected", unavailable, {})
      const account = current.pool.members.get(id)
      if (!account) return context.error("rejected", missing, {})
      return { account: summarize(account, current.pool.activeId) }
    },
    usage: async (_, context) => {
      if (!await refresh()) return context.error("rejected", unavailable, {})
      return { rows: await collectAccountUsage([...pool.members.values()], { signal: context.signal }) }
    },
  })
}

// Events after which a session holds no more transport state.
const SESSION_END_EVENTS = new Set([
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
])

async function watchEvents(ctx: Context, transport: V2Transport, refresh: () => Promise<boolean>, signal: AbortSignal) {
  try {
    for await (const event of ctx.event.subscribe({ signal })) {
      if (signal.aborted) break
      if (event.type === "credential.updated" || event.type === "credential.switched") {
        const id = event.data?.integrationID
        if (id === PROVIDER_ID || (id === undefined && event.type === "credential.updated")) void refresh()
      } else if (SESSION_END_EVENTS.has(event.type)) {
        const sessionID = (event.data as { sessionID?: unknown })?.sessionID
        if (typeof sessionID === "string") transport.endSession(sessionID)
      }
    }
  } catch {
    if (!signal.aborted) log("warn", "OpenCode event stream failed")
  }
}

export async function setupV2(ctx: Context) {
  const support = hostSupport(ctx)
  if (support) throw new Error(`oc-go-multi-auth requires OpenCode ${SUPPORTED_RANGE} (${support}).`)

  const rotation = shared ??= createRotation()
  const roles = createRoleStore(ctx.storage)
  rotation.join(ctx, roles)
  const refresh = () => rotation.refresh(ctx)
  const registrations: Registration[] = []
  let transport: V2Transport | undefined
  const lifetime = new AbortController()
  const cleanup = async () => {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    transport?.dispose()
    rotation.forget(ctx)
    if (rotation.users === 0) {
      shared = undefined
      await rotation.dispose()
    }
    await Promise.all(registrations.map((registration) => registration.dispose()))
  }

  try {
    const authorization = createAuthorization(ctx)
    // A failed or busy 1.x import leaves rotation on the host's credentials and retries at the next start.
    await importLegacyAccounts(ctx, { roles, authorize: () => authorization() })
    await refresh()
    // Handlers are live once registered, so account edits wait for the import and the first listing.
    registrations.push(await registerRpc(ctx, rotation, roles))
    const hooks = createV2Transport(rotation.pool, {
      authorize: async (destination) => (await authorization(destination)) === undefined,
      onAuthStatus: (id, needsAuth) => rotation.status(ctx, id, needsAuth),
    })
    transport = hooks
    const scope = { providerID: PROVIDER_ID }
    // A request proceeds as the pool stands; one during a listing failure also tries to recover.
    const heal = () => rotation.heal(ctx)
    registrations.push(await ctx.session.hook("http.request", (event) => {
      heal()
      return hooks["http.request"](event)
    }, scope))
    registrations.push(await ctx.session.hook("http.response", hooks["http.response"], scope))
    registrations.push(await ctx.session.hook("experimental.ws.handshake", (event) => {
      heal()
      return hooks["experimental.ws.handshake"](event)
    }, scope))
    registrations.push(await ctx.session.hook("experimental.ws.receive", hooks["experimental.ws.receive"], scope))
    registrations.push(await ctx.session.hook("retry", hooks.retry, scope))
    void watchEvents(ctx, hooks, refresh, lifetime.signal)
    // Catch changes between the initial listing and the first subscription read.
    await refresh()
  } catch (error) {
    await cleanup()
    throw error
  }
  return cleanup
}
