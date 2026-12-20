import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { dirname, join } from "path"
import { GoAccountsRpc } from "../rpc"
import { createRoleStore } from "../accounts"

const originalHome = process.env.HOME
let tmpHome: string
let plugin: typeof import("../index").default
let tuiPlugin: typeof import("../tui").default

function installUsageFetch() {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => Response.json({
    usage: {
      rolling: { status: "ok", percent: 12, resetsAt: "Tue, 15 Sep 2026 08:00:00 GMT (secret-usage-key-77aa)" },
      weekly: { status: "ok", percent: 40, resetsAt: "2026-09-20T00:00:00.000Z" },
      monthly: { status: "ok", percent: 90, resetsAt: "2026-10-01T00:00:00.000Z" },
    },
  })) as typeof fetch
  return () => { globalThis.fetch = originalFetch }
}

async function until<T>(read: () => T | undefined, label = "condition"): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = read()
    if (value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

beforeAll(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), "go-plugin-test-"))
  process.env.HOME = tmpHome
  plugin = (await import("../index")).default
  tuiPlugin = (await import("../tui")).default
})

afterAll(() => {
  process.env.HOME = originalHome
  rmSync(tmpHome, { recursive: true, force: true })
})

type ConnectionStatus = { status: string; message: string }
type StatusWrite = { integrationID: string; connection: { id: string }; status?: ConnectionStatus }
type FakeCredential = { id: string; label: string; identity?: string; value: { type: "key"; key: string } | { type: "oauth" | "external" } }

/**
 * OpenCode 2's Go credential store and live event bus as plugins see them
 * (core v2.6.5 Credential and Bus). Contexts sharing one store model plugin
 * instances in one server: every live subscription receives every event, and
 * a subscription sees only events published after its first read.
 */
function fakeCredentialStore(initial: Array<{ id: string; key?: string; label?: string; method?: "oauth" | "external"; identity?: string }> = []) {
  let created = 0
  const credentials: FakeCredential[] = initial.map(({ id, key, method, identity, label }) => ({
    id, identity,
    label: label ?? "OpenCode Go",
    value: method ? { type: method } : { type: "key", key: key ?? `${id}-key` },
  }))
  const listeners = new Set<(event: unknown) => void>()
  const store = {
    credentials,
    listeners,
    kv: new Map<string, unknown>(),
    listings: 0,
    /** Credential ids and env names passed to connection.resolve, in call order. */
    resolved: [] as string[],
    /** An environment variable connection listed after the stored credentials. */
    env: undefined as string | undefined,
    activeID: credentials[0]?.id as string | undefined,
    getError: undefined as Error | undefined,
    /** Makes storage writes of account roles throw. */
    roleWriteError: false,
    /** Runs before each storage write; the write waits for a returned promise. */
    beforeSet: undefined as ((key: string) => Promise<void> | void) | undefined,
    /** A credential id whose resolve call throws. */
    resolveError: undefined as string | undefined,
    /** Runs once a listing has been taken, before integration.get returns it; the listing waits for a returned promise. */
    afterList: undefined as (() => Promise<void> | void) | undefined,
    statusError: undefined as Error | undefined,
    publish(event: unknown) {
      for (const listener of [...listeners]) listener(event)
    },
    /** Like Credential.create with activation: commit, then credential.updated and credential.switched. */
    create(value: FakeCredential["value"] | string) {
      const id = `crd_new_${++created}`
      const label = credentials.length === 0 ? "OpenCode Go" : `OpenCode Go ${credentials.length + 1}`
      credentials.push({ id, label, value: typeof value === "string" ? { type: "key", key: value } : value })
      store.activeID = id
      store.publish({ type: "credential.updated", data: {} })
      store.publish({ type: "credential.switched", data: { integrationID: "opencode-go", credentialID: id } })
      return id
    },
    activate(id: string | undefined) {
      store.activeID = id
      store.publish({ type: "credential.switched", data: { integrationID: "opencode-go", credentialID: id } })
    },
    /** Removes a credential; removing the active one switches to the newest remaining. */
    remove(id: string) {
      credentials.splice(credentials.findIndex((credential) => credential.id === id), 1)
      store.publish({ type: "credential.updated", data: {} })
      if (store.activeID === id) store.activate(credentials.at(-1)?.id)
    },
    /** Lists connections with the statuses one location has set, as the host keeps them per location. */
    connections(statuses: ReadonlyMap<string, ConnectionStatus> = new Map()) {
      const stored = credentials.map((credential) => ({
        type: "credential",
        id: credential.id,
        label: credential.label,
        method: credential.value.type,
        experimental: { identity: credential.identity },
        ...(statuses.has(credential.id) ? { status: statuses.get(credential.id) } : {}),
      })).reverse()
      return [...stored, ...(store.env ? [{ type: "env", name: store.env }] : [])]
    },
  }
  return store
}

function storedRoles(store: ReturnType<typeof fakeCredentialStore>) {
  return [...store.kv].filter(([key]) => key.startsWith("role:")).map(([, value]) => value)
}

function fakeV2Context(options: {
  version?: string
  integrationID?: string
  /** The provider's configured base URL; null leaves it unset. */
  baseURL?: string | null
  models?: unknown[]
  /** Leaves out ctx.model.list, as an older host would. */
  noModelList?: boolean
  /** A credential store shared with other contexts; by default each context has its own. */
  store?: ReturnType<typeof fakeCredentialStore>
} = {}) {
  const hooks: Array<{ name: string; callback: Function; options?: { providerID?: string } }> = []
  const connects: Array<{ integrationID: string; key: string }> = []
  const disposed: string[] = []
  let rpc: { definition: unknown; handlers: Record<string, (input: unknown, context: any) => Promise<unknown>> } | undefined
  const registration = (name: string) => ({ dispose: async () => { disposed.push(name) } })
  const owner = {
    integrationID: options.integrationID,
    baseURL: options.baseURL === undefined ? "https://opencode.ai/zen/go/v1" : options.baseURL,
    models: options.models ?? [],
    onRead: undefined as (() => void) | undefined,
  }
  const store = options.store ?? fakeCredentialStore([{ id: "a", key: "key-a" }, { id: "b", key: "key-b" }])
  const queues = new Set<unknown[]>()
  const subscriptions: AbortSignal[] = []
  /** Status writes this location received, in order, and the status each connection now has here. */
  const statuses: StatusWrite[] = []
  const currentStatus = new Map<string, ConnectionStatus>()
  let rpcRegistered: { imported: boolean } | undefined
  const context = {
    app: { version: options.version ?? "2.6.5", channel: "latest" },
    storage: {
      get: async (key: string) => store.kv.get(key),
      set: async (key: string, value: unknown) => {
        if (store.roleWriteError && key.startsWith("role:")) throw new Error("storage unavailable")
        await store.beforeSet?.(key)
        store.kv.set(key, value)
      },
      remove: async (key: string) => { store.kv.delete(key) },
    },
    provider: {
      get: async () => {
        const data = {
          id: "opencode-go",
          ...(owner.integrationID ? { integrationID: owner.integrationID } : {}),
          ...(owner.baseURL === null ? {} : { settings: { baseURL: owner.baseURL } }),
        }
        owner.onRead?.()
        return { location: {}, data }
      },
    },
    ...(options.noModelList ? {} : { model: { list: async () => ({ location: {}, data: owner.models }) } }),
    event: {
      subscribe: (requestOptions?: { signal?: AbortSignal }) => {
        const signal = requestOptions?.signal
        if (signal) subscriptions.push(signal)
        return (async function* () {
          // Like the SDK adapter, the host subscription starts at the first read.
          const queue: unknown[] = []
          let wake: (() => void) | undefined
          const listener = (event: unknown) => {
            queue.push(event)
            wake?.()
          }
          store.listeners.add(listener)
          queues.add(queue)
          try {
            while (!signal?.aborted) {
              if (queue.length > 0) {
                yield queue.shift()
                continue
              }
              await new Promise<void>((resolve) => {
                wake = resolve
                signal?.addEventListener("abort", () => resolve(), { once: true })
              })
            }
          } finally {
            store.listeners.delete(listener)
            queues.delete(queue)
          }
        })()
      },
    },
    session: {
      hook: async (name: string, callback: Function, hookOptions?: { providerID?: string }) => {
        hooks.push({ name, callback, options: hookOptions })
        return registration(name)
      },
    },
    rpc: {
      register: async (definition: unknown, handlers: any) => {
        rpc = { definition, handlers }
        rpcRegistered = { imported: store.kv.has("legacy-import") }
        return { ...registration("rpc"), events: { emit: async () => {} } }
      },
    },
    integration: {
      get: async ({ integrationID }: { integrationID: string }) => {
        store.listings++
        if (store.getError) throw store.getError
        if (integrationID !== "opencode-go") throw new Error(`unexpected integration ${integrationID}`)
        const connections = store.connections(currentStatus)
        await store.afterList?.()
        return { location: {}, data: { id: "opencode-go", name: "OpenCode Go", methods: [], connections } }
      },
      connection: {
        active: async () => store.activeID
          ? { type: "credential", id: store.activeID }
          : store.env ? { type: "env", name: store.env } : undefined,
        status: async (input: StatusWrite) => {
          statuses.push(input)
          if (store.statusError) throw store.statusError
          if (input.status) currentStatus.set(input.connection.id, input.status)
          else currentStatus.delete(input.connection.id)
        },
        resolve: async (connection: { type: string; id?: string; name?: string }) => {
          store.resolved.push(connection.id ?? `env:${connection.name}`)
          if (connection.id !== undefined && connection.id === store.resolveError) throw new Error("resolve failed")
          if (connection.type === "env") return { type: "key", key: "env-key" }
          return store.credentials.find((credential) => credential.id === connection.id)?.value
        },
      },
      connect: {
        key: async (input: { integrationID: string; key: string }) => {
          connects.push(input)
          store.create(input.key)
        },
      },
    },
    credential: {
      activate: async ({ credentialID }: { credentialID: string }) => store.activate(credentialID),
    },
  }
  const call = async (method: string, input: unknown, signal: AbortSignal = new AbortController().signal) => rpc!.handlers[method](input, {
    signal,
    error: (type: string, message: string, data: unknown) => ({ type, message, data }),
  })
  const pendingEvents = () => [...queues].reduce((total, queue) => total + queue.length, 0)
  return {
    context, hooks, connects, disposed, call, emit: store.publish, owner, store, subscriptions, pendingEvents, statuses, currentStatus,
    get rpc() { return rpc },
    get rpcRegistered() { return rpcRegistered },
  }
}

describe("OpenCode V2 server adapter", () => {
  const cleanups: Array<() => Promise<void>> = []
  const setupV2 = async (context: unknown) => {
    const cleanup = await plugin.setup(context as never) as (() => Promise<void>) | undefined
    if (cleanup) cleanups.push(cleanup)
    return cleanup
  }
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
  })

  it("registers provider-scoped hooks and the RPC even without accounts", async () => {
    const host = fakeV2Context({ version: "2.6.3", store: fakeCredentialStore() })
    const cleanup = (await setupV2(host.context))!

    expect(host.rpc?.definition).toBe(GoAccountsRpc)
    expect(host.hooks.map((hook) => hook.name)).toEqual([
      "http.request",
      "http.response",
      "experimental.ws.handshake",
      "experimental.ws.receive",
      "retry",
    ])
    expect(host.hooks.every((hook) => hook.options?.providerID === "opencode-go")).toBe(true)
    expect(host.connects).toEqual([])

    await cleanup()
    await cleanup()
    cleanups.length = 0
    expect(host.disposed.sort()).toEqual([
      "experimental.ws.handshake",
      "experimental.ws.receive",
      "http.request",
      "http.response",
      "retry",
      "rpc",
    ])
  })

  it("shares one account pool across plugin instances until the last one cleans up", async () => {
    const first = fakeV2Context()
    const second = fakeV2Context({ store: first.store })
    const cleanupFirst = (await setupV2(first.context))!
    await setupV2(second.context)

    const invalid = () => new Response("{}", { status: 401 })
    const event = { sessionID: "s", agent: "a", model: { providerID: "opencode-go", id: "m" }, kind: "primary" }
    const request = new Request("https://opencode.ai/zen/go/v1/chat/completions", { headers: { authorization: "Bearer host" } })
    const hook = (host: typeof first, name: string) => host.hooks.find((candidate) => candidate.name === name)!.callback
    await hook(first, "http.request")({ ...event, request })
    await hook(first, "http.response")({ ...event, request, response: invalid() })
    await cleanupFirst()

    const next = new Request("https://opencode.ai/zen/go/v1/chat/completions", { headers: { authorization: "Bearer host" } })
    await hook(second, "http.request")({ ...event, request: next })
    expect(next.headers.get("authorization")).toBe("Bearer key-b")
  })

  const sessionEvent = { sessionID: "ses_1", agent: "build", model: { providerID: "opencode-go", id: "glm" }, kind: "primary" }
  const hookOf = (host: ReturnType<typeof fakeV2Context>, name: string) => host.hooks.find((candidate) => candidate.name === name)!.callback
  const goRequest = () => new Request("https://opencode.ai/zen/go/v1/chat/completions", { headers: { authorization: "Bearer host" } })
  const logText = () => readFileSync(join(tmpHome, ".config", "opencode", "oc-go-multi-auth.log"), "utf-8")
  const attempt = async (host: ReturnType<typeof fakeV2Context>, response?: Response) => {
    const request = goRequest()
    await hookOf(host, "http.request")({ ...sessionEvent, request })
    if (response) await hookOf(host, "http.response")({ ...sessionEvent, request, response })
    return request.headers.get("authorization")
  }

  it("imports the 1.x account file before the first listing and rotates with it at once", async () => {
    const file = join(tmpHome, ".config", "opencode", "opencode-go-accounts.json")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({
      version: 1,
      rotationIndex: 0,
      accounts: [
        { apiKey: "legacy-fallback-key", label: "Paid", addedAt: 1, enabled: true, role: "overage_fallback" },
        { apiKey: "native-key", label: "Already native", addedAt: 2, enabled: true, role: "primary" },
      ],
    }))
    try {
      const store = fakeCredentialStore([{ id: "native", key: "native-key" }])
      const host = fakeV2Context({ store })
      await setupV2(host.context)
      // Account edits are served only once the import and the first listing are done.
      expect(host.rpcRegistered).toEqual({ imported: true })
      expect(host.connects.map((connect) => connect.key)).toEqual(["legacy-fallback-key"])
      expect(store.activeID).toBe("native")
      const { accounts } = await host.call("list", {}) as { accounts: Array<{ id: string; role: string }> }
      expect(accounts.map(({ role }) => role).sort()).toEqual(["overage_fallback", "primary"])
      expect(await attempt(host, new Response(null, { status: 401 }))).toBe("Bearer native-key")
      expect(await attempt(host)).toBe("Bearer legacy-fallback-key")
      expect(store.kv.get("legacy-import")).toBeDefined()
    } finally {
      rmSync(file, { force: true })
    }
  })

  it("keeps credentials without a role out of rotation until the 1.x import completes", async () => {
    const file = join(tmpHome, ".config", "opencode", "opencode-go-accounts.json")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ accounts: [{ apiKey: "legacy-spare-key", enabled: true, role: "overage_fallback" }] }))
    try {
      const store = fakeCredentialStore()
      store.roleWriteError = true
      const host = fakeV2Context({ store })
      await setupV2(host.context)
      // The key was added but its overage role was not saved: it must not serve as a primary.
      expect(store.credentials.map(({ value }) => value)).toEqual([{ type: "key", key: "legacy-spare-key" }])
      expect(store.kv.has("legacy-import")).toBe(false)
      expect(await attempt(host)).toBe("Bearer host")
      expect(logText()).toContain("credentials without a role stay disabled")

      // A later start completes the import; from then on a credential without a role is primary.
      store.roleWriteError = false
      const native = store.create("native-key")
      const next = fakeV2Context({ store })
      await setupV2(next.context)
      expect(store.kv.has("legacy-import")).toBe(true)
      expect(store.kv.has(`role:${native}`)).toBe(false)
      expect(await attempt(next)).toBe("Bearer native-key")
    } finally {
      rmSync(file, { force: true })
    }
  })

  it("starts at most one listing per 10 seconds from requests in any location while listing fails, and warns once", async () => {
    const store = fakeCredentialStore([{ id: "a", key: "key-a" }])
    const first = fakeV2Context({ store })
    const second = fakeV2Context({ store })
    await setupV2(first.context)
    await setupV2(second.context)
    const warnings = () => logText().split("\n").filter((line) => line.includes("could not be listed")).length
    const warned = warnings()
    store.getError = new Error("down")
    expect(await first.call("list", {})).toMatchObject({ type: "rejected" })
    const realNow = Date.now
    let time = realNow()
    Date.now = () => time
    try {
      // An HTTP request in one location and a WebSocket handshake in the other, at `at` ms after the first.
      const start = time
      const both = async (at: number) => {
        time = start + at
        expect(await attempt(first)).toBe("Bearer host")
        const handshake = { ...sessionEvent, url: "wss://opencode.ai/zen/go/v1/responses", headers: { Authorization: "Bearer host" } }
        await hookOf(second, "experimental.ws.handshake")(handshake)
        expect(handshake.headers.Authorization).toBe("Bearer host")
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      const listings = store.listings
      for (const at of [0, 5_000, 9_999]) await both(at)
      expect(store.listings).toBe(listings + 1)
      await both(10_000)
      expect(store.listings).toBe(listings + 2)
      await both(19_999)
      expect(store.listings).toBe(listings + 2)
    } finally {
      Date.now = realNow
    }
    // The failure is reported when listing starts failing, not at every retry.
    expect(warnings()).toBe(warned + 1)
    store.getError = undefined
    expect(await first.call("list", {})).toMatchObject({ accounts: [{ id: "a" }] })
    store.getError = new Error("down again")
    expect(await first.call("list", {})).toMatchObject({ type: "rejected" })
    expect(warnings()).toBe(warned + 2)
  })

  it.each([
    ["another location stays open", false],
    ["it was the last location and a new one has set up since", true],
  ])("applies a role change whose location cleaned up while the role was being saved, when %s", async (_name, replaced) => {
    const store = fakeCredentialStore([{ id: "a", key: "key-a" }, { id: "b", key: "key-b" }])
    const first = fakeV2Context({ store })
    const cleanupFirst = (await setupV2(first.context))!
    let second = fakeV2Context({ store })
    if (!replaced) await setupV2(second.context)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let reached = false
    store.beforeSet = (key) => {
      if (key !== "role:a") return
      reached = true
      return gate
    }
    const change = first.call("setRole", { id: "a", role: "disabled" })
    await until(() => reached || undefined, "role write in progress")
    await cleanupFirst()
    cleanups.splice(cleanups.indexOf(cleanupFirst), 1)
    if (replaced) {
      // The new location lists before the role is saved, so it starts with key-a as a primary.
      second = fakeV2Context({ store })
      await setupV2(second.context)
      expect(await attempt(second)).toBe("Bearer key-a")
    }
    release()
    await change
    expect(store.kv.get("role:a")).toBe("disabled")
    expect(await attempt(second)).toBe("Bearer key-b")
  })

  it("lists the credentials again on a later request after a failed listing", async () => {
    const host = fakeV2Context()
    const { store } = host
    await setupV2(host.context)
    store.resolveError = "b"
    expect(await host.call("list", {})).toMatchObject({ type: "rejected" })
    store.resolveError = undefined
    const listings = store.listings
    // The request itself is left to the host, and starts a listing in the background.
    expect(await attempt(host)).toBe("Bearer host")
    await until(() => store.listings > listings ? true : undefined, "listing started by the request")
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(await attempt(host)).toBe("Bearer key-a")
  })

  it("rejects unsupported OpenCode versions before registering hooks", async () => {
    for (const version of ["1.18.29", "2.5.9", "2.6.2", "3.0.0"]) {
      const host = fakeV2Context({ version })
      await expect(setupV2(host.context)).rejects.toThrow(">=2.6.3 <3")
      expect(host.hooks).toEqual([])
    }
  })

  it("rejects a host that cannot add or activate credentials before importing or registering anything", async () => {
    for (const strip of [
      (host: ReturnType<typeof fakeV2Context>) => { delete (host.context.integration as { connect?: unknown }).connect },
      (host: ReturnType<typeof fakeV2Context>) => { delete (host.context as { credential?: unknown }).credential },
    ]) {
      const host = fakeV2Context({ version: "0.0.0-dev" })
      strip(host)
      await expect(setupV2(host.context)).rejects.toThrow("missing plugin APIs")
      expect(host.hooks).toEqual([])
      expect(host.rpc).toBeUndefined()
      expect(host.store.listings).toBe(0)
    }
  })

  it("resolves only listed Go key credentials and rejects foreign ids from RPC, events and storage", async () => {
    const store = fakeCredentialStore([
      { id: "own", key: "secret-usage-key-77aa", label: "Work" },
      { id: "shared", identity: "other" }, { id: "oauth", method: "oauth" }, { id: "external", method: "external" },
    ])
    store.env = "GO_KEY"
    store.activeID = "foreign"
    const host = fakeV2Context({ store })
    await createRoleStore(host.context.storage as never).set("foreign", "disabled")
    await setupV2(host.context)
    const before = store.listings
    host.emit({ type: "credential.switched", data: { integrationID: "other", credentialID: "foreign" } })
    host.emit({ type: "credential.updated", data: { integrationID: "other", credentialID: "foreign" } })
    await until(() => host.pendingEvents() === 0 ? true : undefined)
    expect(store.listings).toBe(before)
    host.emit({ type: "credential.updated", data: { integrationID: "opencode-go", credentialID: "foreign" } })
    await until(() => store.listings > before ? true : undefined)
    expect(await host.call("list", {})).toEqual({
      accounts: [{ id: "own", label: "Work", role: "primary", keyHint: "...77aa", active: false }],
    })
    for (const id of ["foreign", "shared", "oauth", "external", "GO_KEY"]) {
      expect(await host.call("setRole", { id, role: "primary" })).toMatchObject({ type: "rejected" })
    }
    expect(await host.call("setRole", { id: "own", role: "unexpected" })).toMatchObject({ type: "rejected" })
    expect(storedRoles(store)).toEqual(["disabled"])
    expect(new Set(store.resolved)).toEqual(new Set(["own"]))
    expect(await attempt(host)).toBe("Bearer secret-usage-key-77aa")
  })

  it("leaves env-only requests and retries alone, then follows native additions, activation, rename and removal", async () => {
    const store = fakeCredentialStore()
    store.env = "GO_KEY"
    const host = fakeV2Context({ store })
    await setupV2(host.context)
    expect(await attempt(host)).toBe("Bearer host")
    const retry = { ...sessionEvent, error: { status: 401 }, decision: { retry: true, delay: 2000 } }
    await hookOf(host, "retry")(retry)
    expect(retry.decision).toEqual({ retry: true, delay: 2000 })
    expect(logText()).toContain("no enabled OpenCode Go key credentials")
    const first = store.create("key-a")
    await until(() => store.resolved.includes(first) ? true : undefined)
    expect(await attempt(host)).toBe("Bearer key-a")
    const second = store.create("key-b")
    await until(() => store.resolved.includes(second) ? true : undefined)
    expect(await attempt(host)).toBe("Bearer key-b")
    store.resolved.length = 0
    store.activate(first)
    await until(() => store.resolved.length || undefined)
    expect(await attempt(host)).toBe("Bearer key-a")
    store.credentials[0].label = "Renamed"
    host.emit({ type: "credential.updated", data: {} })
    expect(await host.call("list", {})).toMatchObject({
      accounts: [{ id: first, label: "Renamed", active: true }, { id: second, active: false }],
    })
    store.remove(first)
    expect(await host.call("setRole", { id: first, role: "disabled" })).toMatchObject({ type: "rejected" })
    expect(await attempt(host)).toBe("Bearer key-b")
    expect(host.connects).toEqual([])
  })

  it("catches a key added between the first listing and event subscription", async () => {
    const store = fakeCredentialStore()
    store.afterList = () => {
      store.afterList = undefined
      store.create("key-added-during-setup")
    }
    const host = fakeV2Context({ store })
    await setupV2(host.context)
    expect(await attempt(host)).toBe("Bearer key-added-during-setup")
  })

  it("coalesces concurrent changes across instances into one more listing, including unscoped updates", async () => {
    const host = fakeV2Context()
    const { store } = host
    const other = fakeV2Context({ store })
    await setupV2(host.context)
    await setupV2(other.context)
    const before = store.listings
    let release!: () => void
    const gate = new Promise<void>((done) => { release = done })
    store.afterList = () => gate
    host.emit({ type: "credential.updated" })
    await until(() => store.listings > before ? true : undefined)
    store.create("key-c")
    await until(() => host.pendingEvents() + other.pendingEvents() === 0 ? true : undefined)
    const inFlight = store.listings
    release()
    expect(inFlight).toBe(before + 1)
    await until(() => store.resolved.includes("crd_new_1") ? true : undefined)
    expect(store.listings).toBe(before + 2)
    expect(await attempt(host)).toBe("Bearer key-c")
  })

  it("applies roles immediately, parks malformed stored roles and keeps secrets out of RPC, logs and storage", async () => {
    const secret = "go-private-key-1234"
    const store = fakeCredentialStore([{ id: "a", key: secret, label: `Pasted ${secret}` }, { id: "b", key: "key-b" }])
    const host = fakeV2Context({ store })
    await setupV2(host.context)
    const results = [await host.call("list", {})]
    for (const role of ["overage_fallback", "disabled", "primary"]) {
      const result = await host.call("setRole", { id: "a", role })
      results.push(result)
      expect(result).toMatchObject({ account: { id: "a", active: true, role, keyHint: "...1234" } })
      expect(await attempt(host)).toBe(role === "primary" ? `Bearer ${secret}` : "Bearer key-b")
    }
    expect(storedRoles(store)).toEqual(["primary"])
    expect(JSON.stringify([results, [...store.kv]])).not.toContain(secret)
    store.kv.set("role:a", { invalid: true })
    expect(await host.call("list", {})).toMatchObject({ accounts: [{ role: "disabled" }, { role: "primary" }] })
    expect(await attempt(host)).toBe("Bearer key-b")
    store.getError = new Error(secret)
    const rejected = await host.call("list", {})
    expect(rejected).toMatchObject({ type: "rejected" })
    expect(await attempt(host)).toBe("Bearer host")
    expect(JSON.stringify([rejected, logText()])).not.toContain(secret)
  })

  it("reports confirmed auth failures only, clears on success and removal, and contains status errors", async () => {
    const secret = "go-private-key-7890"
    const store = fakeCredentialStore([{ id: "a", key: secret }])
    const host = fakeV2Context({ store })
    await setupV2(host.context)
    for (const [status, body] of [[402, "invalid API key"], [403, "entitlement required"], [429, "quota exceeded"]] as const) {
      await attempt(host, new Response(body, { status, headers: { "content-type": "text/plain" } }))
    }
    expect(host.statuses).toEqual([])
    await attempt(host, new Response(`invalid API key ${secret}`, { status: 401 }))
    await until(() => host.statuses[0])
    expect(host.statuses[0]).toMatchObject({
      integrationID: "opencode-go", connection: { id: "a" },
      status: {
        status: "needs_auth",
        message: "OpenCode Go rejected this API key. Add a new key in OpenCode's provider settings, then remove this one.",
      },
    })
    await attempt(host, new Response("ok"))
    await until(() => host.statuses[1])
    expect(host.statuses[1].status).toBeUndefined()
    await attempt(host, new Response(`API key expired: ${secret}`, { status: 403, headers: { "content-type": "text/plain" } }))
    await until(() => host.statuses[2])
    expect(host.statuses[2].status).toEqual(host.statuses[0].status)
    store.statusError = new Error(secret)
    store.remove("a")
    await until(() => host.statuses[3])
    expect(host.statuses[3].status).toBeUndefined()
    expect(logText()).toContain("Go connection status update failed")
    expect(JSON.stringify([host.statuses, logText()])).not.toContain(secret)
  })

  it("clears needs_auth in each location that reported it, and forgets a location on cleanup", async () => {
    const store = fakeCredentialStore([{ id: "a", key: "key-a" }])
    const first = fakeV2Context({ store })
    const second = fakeV2Context({ store })
    const cleanupFirst = (await setupV2(first.context))!
    await setupV2(second.context)

    await attempt(first, new Response("invalid API key", { status: 401 }))
    await until(() => first.currentStatus.get("a"))
    // The blocked key is the last one left, so the other location probes it and succeeds.
    expect(await attempt(second, new Response("ok"))).toBe("Bearer key-a")
    await until(() => first.currentStatus.has("a") ? undefined : true, "status cleared in the first location")
    expect(second.statuses).toEqual([])

    await attempt(first, new Response("invalid API key", { status: 401 }))
    await until(() => first.currentStatus.get("a"))
    const written = first.statuses.length
    // The first location cleans up while its own listing (which reports its needs_auth) is in
    // flight and another of its refreshes is queued; its host calls fail once it is gone.
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let reached = false
    store.afterList = async () => {
      reached = true
      await gate
    }
    const listing = first.call("list", {})
    await until(() => reached || undefined, "listing in flight")
    store.afterList = undefined
    // The second location's refresh is queued first, then coalesced into the first location's.
    const fromSecond = second.call("list", {})
    const queued = first.call("list", {})
    first.context.integration.get = async () => { throw new Error("location disposed") }
    await cleanupFirst()
    cleanups.splice(cleanups.indexOf(cleanupFirst), 1)
    release()
    await Promise.allSettled([listing, queued])
    expect(await fromSecond).toMatchObject({ accounts: [{ id: "a" }] })
    // The surviving location still rotates, and the gone one gets no more writes.
    expect(await attempt(second, new Response("ok"))).toBe("Bearer key-a")
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(first.statuses).toHaveLength(written)
  })

  it("still runs a refresh another location asked for when the location it was coalesced into cleans up", async () => {
    const store = fakeCredentialStore([{ id: "a", key: "key-a" }])
    const first = fakeV2Context({ store })
    const second = fakeV2Context({ store })
    const cleanupFirst = (await setupV2(first.context))!
    await setupV2(second.context)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let reached = false
    store.afterList = async () => {
      reached = true
      await gate
    }
    const inFlight = second.call("list", {})
    await until(() => reached || undefined, "listing in flight")
    store.afterList = undefined
    // Added without an event, after the in-flight listing was taken.
    store.credentials.push({ id: "late", label: "Late", value: { type: "key", key: "key-late" } })
    const later = second.call("list", {})
    void first.call("list", {})
    await cleanupFirst()
    cleanups.splice(cleanups.indexOf(cleanupFirst), 1)
    release()
    await inFlight
    expect(await later).toMatchObject({ accounts: [{ id: "a" }, { id: "late" }] })
  })

  it("keeps blocked and cooling keys and their statuses while the credentials cannot be listed", async () => {
    const store = fakeCredentialStore([{ id: "a", key: "key-a" }, { id: "b", key: "key-b" }, { id: "c", key: "key-c" }])
    const host = fakeV2Context({ store })
    await setupV2(host.context)
    expect(await attempt(host, new Response("invalid API key", { status: 401 }))).toBe("Bearer key-a")
    expect(await attempt(host, new Response("quota exceeded", { status: 429 }))).toBe("Bearer key-b")
    await until(() => host.currentStatus.get("a"))
    const written = host.statuses.length

    for (const fail of [() => { store.getError = new Error("transient") }, () => { store.resolveError = "b" }]) {
      fail()
      expect(await host.call("list", {})).toMatchObject({ type: "rejected" })
      // Selection is left to the host until a listing succeeds.
      expect(await attempt(host)).toBe("Bearer host")
      store.getError = undefined
      store.resolveError = undefined
      expect(await host.call("list", {})).toMatchObject({ accounts: [{ id: "a" }, { id: "b" }, { id: "c" }] })
      // A new session has no failures of its own to exclude, so only the pool's state keeps a and b out.
      const fresh = goRequest()
      await hookOf(host, "http.request")({ ...sessionEvent, sessionID: `ses_${host.statuses.length}_${store.listings}`, request: fresh })
      expect(fresh.headers.get("authorization")).toBe("Bearer key-c")
      expect(host.statuses).toHaveLength(written)
    }
    expect(host.currentStatus.get("a")).toMatchObject({ status: "needs_auth" })
  })

  it("keeps the pool away from a provider bound to another integration and says so", async () => {
    const host = fakeV2Context({ integrationID: "opencode" })
    await setupV2(host.context)
    expect(host.hooks).toHaveLength(5)
    expect(host.connects).toEqual([])

    const gateway = goRequest()
    await hookOf(host, "http.request")({ ...sessionEvent, request: gateway })
    expect(gateway.headers.get("authorization")).toBe("Bearer host")
    const handshake = { ...sessionEvent, url: "wss://gateway.example/v1/responses", headers: { Authorization: "Bearer host" } }
    await hookOf(host, "experimental.ws.handshake")(handshake)
    expect(handshake.headers).toEqual({ Authorization: "Bearer host" })

    const log = readFileSync(join(tmpHome, ".config", "opencode", "oc-go-multi-auth.log"), "utf-8")
    expect(log).toContain('"msg":"rotation inactive"')

    // A reload that binds the provider back to the Go integration turns rotation on without a restart.
    host.owner.integrationID = "opencode-go"
    const own = goRequest()
    await hookOf(host, "http.request")({ ...sessionEvent, request: own })
    expect(own.headers.get("authorization")).toBe("Bearer key-a")
  })

  describe("destination guard", () => {
    const sent = async (host: ReturnType<typeof fakeV2Context>, url: string, event: Record<string, unknown> = sessionEvent) => {
      const request = new Request(url, { headers: { authorization: "Bearer host" } })
      await hookOf(host, "http.request")({ ...event, request })
      return request.headers.get("authorization")
    }
    const socket = async (host: ReturnType<typeof fakeV2Context>, url: string, event: Record<string, unknown> = sessionEvent) => {
      const handshake = { ...event, url, headers: { Authorization: "Bearer host" } }
      await hookOf(host, "experimental.ws.handshake")(handshake)
      return handshake.headers.Authorization
    }

    it("keeps a key off a request prepared for another gateway even after the provider is Go-owned again", async () => {
      const host = fakeV2Context()
      await setupV2(host.context)
      // The request was built while a Console integration owned the provider; the provider is Go's by the time the hook runs.
      expect(await sent(host, "https://gateway.example/v1/chat/completions")).toBe("Bearer host")
      expect(await socket(host, "wss://gateway.example/v1/responses")).toBe("Bearer host")
      expect(logText()).toContain("https://gateway.example")
      expect(logText()).not.toContain("chat/completions")
      expect(await sent(host, "https://opencode.ai/zen/go/v1/chat/completions")).toBe("Bearer key-a")
    })

    it("compares exact origin and path segments, ignoring query and fragment", async () => {
      const host = fakeV2Context()
      await setupV2(host.context)
      for (const url of [
        "https://opencode.ai/zen/go/chat/completions",
        "https://opencode.ai/zen/go/v1evil/chat/completions",
        "https://opencode.ai/zen/go/v1/../other",
        "https://opencode.ai.evil.example/zen/go/v1/chat/completions",
        "https://opencode.ai@evil.example/zen/go/v1/chat/completions",
        "https://opencode.ai:8443/zen/go/v1/chat/completions",
        "http://opencode.ai/zen/go/v1/chat/completions",
        "https://evil.example/path?https://opencode.ai/zen/go/v1/chat/completions#/zen/go/v1",
      ]) expect(await sent(host, url)).toBe("Bearer host")
      expect(await sent(host, "https://opencode.ai/zen/go/v1/chat/completions?next=https://evil.example#frag")).toBe("Bearer key-a")
      expect(await sent(host, "https://opencode.ai/zen/go/v1")).toBe("Bearer key-a")
      expect(await sent(host, "https://OPENCODE.AI:443/zen/go/v1/messages")).toBe("Bearer key-a")
    })

    it("accepts wss for an https base and refuses a ws downgrade or another port", async () => {
      const host = fakeV2Context()
      await setupV2(host.context)
      expect(await socket(host, "wss://opencode.ai/zen/go/v1/responses")).toBe("Bearer key-a")
      expect(await socket(host, "ws://opencode.ai/zen/go/v1/responses")).toBe("Bearer host")
      expect(await socket(host, "wss://opencode.ai:8443/zen/go/v1/responses")).toBe("Bearer host")
      expect(await socket(host, "wss://opencode.ai/zen/gone/v1/responses")).toBe("Bearer host")

      const local = fakeV2Context({ baseURL: "http://127.0.0.1:8080/go" })
      await setupV2(local.context)
      expect(await socket(local, "ws://127.0.0.1:8080/go/responses")).toBe("Bearer key-a")
      expect(await socket(local, "wss://127.0.0.1:8080/go/responses")).toBe("Bearer host")
    })

    it("follows a custom provider base URL and a model's or variant's own base URL", async () => {
      const models = [
        { providerID: "opencode-go", id: "glm", modelID: "glm", settings: { baseURL: "https://model.example/v1" }, variants: [{ id: "fast", settings: { baseURL: "https://variant.example/v1/" } }] },
        { providerID: "other", id: "glm", modelID: "glm", settings: { baseURL: "https://wrong.example/v1" }, variants: [] },
      ]
      const host = fakeV2Context({ baseURL: "https://proxy.example/go", models })
      await setupV2(host.context)
      expect(await sent(host, "https://proxy.example/go/chat/completions")).toBe("Bearer key-a")
      expect(await sent(host, "https://opencode.ai/zen/go/v1/chat/completions")).toBe("Bearer host")
      expect(await sent(host, "https://model.example/v1/messages")).toBe("Bearer key-a")
      expect(await sent(host, "https://wrong.example/v1/messages")).toBe("Bearer host")
      // A variant's base URL counts only for the selected variant.
      expect(await sent(host, "https://variant.example/v1/chat/completions")).toBe("Bearer host")
      const fast = { ...sessionEvent, model: { providerID: "opencode-go", id: "glm", variant: "fast" } }
      expect(await sent(host, "https://variant.example/v1/chat/completions", fast)).toBe("Bearer key-a")
      expect(await socket(host, "wss://variant.example/v1/responses", fast)).toBe("Bearer key-a")
      // A model that is not in the list falls back to the provider's base URL alone.
      const unknown = { ...sessionEvent, model: { providerID: "opencode-go", id: "unlisted" } }
      expect(await sent(host, "https://model.example/v1/messages", unknown)).toBe("Bearer host")
    })

    it("takes a model's base URLs from its own listing, never from an alias that names it as upstream", async () => {
      const exact = { providerID: "opencode-go", id: "glm", modelID: "glm", settings: { baseURL: "https://model.example/v1" }, variants: [{ id: "fast", settings: { baseURL: "https://variant.example/v1" } }] }
      const alias = { providerID: "opencode-go", id: "alias", modelID: "glm", settings: { baseURL: "https://alias.example/v1" }, variants: [{ id: "fast", settings: { baseURL: "https://aliasvariant.example/v1" } }] }
      const fast = { ...sessionEvent, model: { providerID: "opencode-go", id: "glm", variant: "fast" } }
      for (const models of [[alias, exact], [exact, alias]]) {
        const host = fakeV2Context({ baseURL: "https://proxy.example/go", models })
        await setupV2(host.context)
        const selected = { ...sessionEvent, model: { providerID: "opencode-go", id: "glm" } }
        expect(await sent(host, "https://model.example/v1/messages", selected)).toBe("Bearer key-a")
        expect(await sent(host, "https://alias.example/v1/messages", selected)).toBe("Bearer host")
        expect(await sent(host, "https://variant.example/v1/chat/completions", fast)).toBe("Bearer key-a")
        expect(await socket(host, "wss://variant.example/v1/responses", fast)).toBe("Bearer key-a")
        expect(await sent(host, "https://aliasvariant.example/v1/chat/completions", fast)).toBe("Bearer host")
        expect(await socket(host, "wss://aliasvariant.example/v1/responses", fast)).toBe("Bearer host")
        expect(await socket(host, "wss://alias.example/v1/responses", selected)).toBe("Bearer host")
      }
    })

    it("stays out of routing it cannot match, and names only an origin", async () => {
      const unresolved = fakeV2Context({ baseURL: "https://${GATEWAY_HOST}/v1?token=sekrit-value" })
      await setupV2(unresolved.context)
      expect(await sent(unresolved, "https://opencode.ai/zen/go/v1/chat/completions")).toBe("Bearer host")
      expect(logText()).toContain("unresolved")
      expect(logText()).not.toContain("sekrit-value")

      const none = fakeV2Context({ baseURL: null, noModelList: true })
      await setupV2(none.context)
      expect(await sent(none, "https://opencode.ai/zen/go/v1/chat/completions")).toBe("Bearer host")
      expect(logText()).toContain("no base URL configured")
    })

    it("refuses an attempt whose configuration changed while the destination was checked", async () => {
      const host = fakeV2Context({ baseURL: "https://proxy.example/go", models: [] })
      await setupV2(host.context)
      let reads = 0
      host.owner.onRead = () => {
        // Runs after the first read (the provider check) built its data, so the re-read after the model list sees the change.
        if (++reads === 1) host.owner.baseURL = "https://opencode.ai/zen/go/v1"
      }
      expect(await sent(host, "https://opencode.ai/zen/go/v1/chat/completions")).toBe("Bearer host")
      expect(logText()).toContain("configuration changed")
    })

  })

  it("drops a session's unsettled exchange when the host reports its execution ended", async () => {
    const host = fakeV2Context()
    await setupV2(host.context)
    const rateLimit = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Rate limit exceeded" } })
    const handshake = () => hookOf(host, "experimental.ws.handshake")({ ...sessionEvent, url: "wss://opencode.ai/zen/go/v1/responses", headers: { Authorization: "Bearer host" } })

    await handshake()
    host.emit({ type: "session.execution.interrupted", data: { sessionID: "ses_other", reason: "user" } })
    host.emit({ type: "session.text.delta", data: { sessionID: "ses_1" } })
    host.emit({ type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "user" } })
    await until(() => host.pendingEvents() === 0 ? true : undefined, "event stream drained")
    hookOf(host, "experimental.ws.receive")({ ...sessionEvent, frame: rateLimit })
    const afterEnd = goRequest()
    await hookOf(host, "http.request")({ ...sessionEvent, request: afterEnd })
    expect(afterEnd.headers.get("authorization")).toBe("Bearer key-a")

    // Without the event the same frame cools key-a.
    await handshake()
    hookOf(host, "experimental.ws.receive")({ ...sessionEvent, frame: rateLimit })
    const afterFrame = goRequest()
    await hookOf(host, "http.request")({ ...sessionEvent, request: afterFrame })
    expect(afterFrame.headers.get("authorization")).toBe("Bearer key-b")
  })

  it("stops listening for session and credential events on cleanup", async () => {
    const host = fakeV2Context()
    const cleanup = (await setupV2(host.context))!
    expect(host.subscriptions.length).toBeGreaterThan(0)
    expect(host.subscriptions.some((signal) => signal.aborted)).toBe(false)
    await cleanup()
    cleanups.length = 0
    expect(host.subscriptions.every((signal) => signal.aborted)).toBe(true)
    await until(() => host.store.listeners.size === 0 ? true : undefined, "subscriptions closed")
  })

  it("stops a usage query when the RPC caller goes away", async () => {
    const host = fakeV2Context()
    const originalFetch = globalThis.fetch
    globalThis.fetch = (() => new Promise(() => {})) as typeof fetch
    try {
      await setupV2(host.context)
      const caller = new AbortController()
      const pending = host.call("usage", {}, caller.signal) as Promise<{ rows: Array<Record<string, unknown>> }>
      caller.abort()
      const started = Date.now()
      expect((await pending).rows[0]).toMatchObject({ kind: "error", error: "timed out" })
      expect(Date.now() - started).toBeLessThan(1_000)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it("returns usage rows without keys", async () => {
    const host = fakeV2Context({ store: fakeCredentialStore([{ id: "a", key: "secret-usage-key-77aa", label: "Work" }]) })
    const restore = installUsageFetch()
    try {
      await setupV2(host.context)
      const result = await host.call("usage", {}) as { rows: Array<Record<string, unknown>> }
      expect(result.rows[0]).toMatchObject({ kind: "ok", index: 0, account: { label: "Work", role: "primary" }, keyHint: "...77aa" })
      expect(Object.keys(result.rows[0]).sort()).toEqual(["account", "index", "keyHint", "kind", "payload"])
      expect(JSON.stringify(result)).not.toContain("secret-usage-key-77aa")
    } finally {
      restore()
    }
  })

})

describe("OpenCode V2 SDK event adapter", () => {
  // Setup lists credentials right after requesting the subscription, so a
  // credential created after that listing must reach the subscription. The host
  // side here is modeled on core v2.6.5 Bus.subscribe: a live PubSub stream.
  it("subscribes to the host stream during the first read, before it settles", async () => {
    const adapterPath = Bun.resolveSync("@opencode/plugin/promise/adapter", import.meta.dir)
    const { fromPromise } = await import(adapterPath)
    // The adapter's own Effect copy, so the host stream runs on the same runtime.
    const { Effect, Exit, PubSub, Scope, Stream } = await import(Bun.resolveSync("effect", dirname(adapterPath)))
    const pubsub = Effect.runSync(PubSub.unbounded())
    const delivered: unknown[] = []
    const subscribe = () => Stream.unwrap(Effect.sync(() => Stream.fromPubSub(pubsub))).pipe(
      Stream.filter(() => true),
      Stream.tap((event: unknown) => Effect.sync(() => { delivered.push(event) })),
    )
    // Every host member the adapter reads at setup, as inert stubs.
    const stub = (path: string): any => new Proxy(() => {}, {
      get: (_target, key) => {
        if (typeof key === "symbol") return undefined
        return path === "" && key === "event" ? { subscribe } : stub(`${path}.${key}`)
      },
      apply: () => Effect.void,
    })
    let ctx: any
    const scope = Effect.runSync(Scope.make())
    await Effect.runPromise(fromPromise({ id: "order-probe", setup: async (context: unknown) => { ctx = context } }).effect(stub("")).pipe(Scope.provide(scope)))
    try {
      const controller = new AbortController()
      const iterator = ctx.event.subscribe({ signal: controller.signal })[Symbol.asyncIterator]()
      const first = iterator.next()
      // A credential.updated envelope as core v2.6.5 publishes it, sent synchronously after
      // the first read was requested, with no await in between.
      const event = { id: "evt_probe", created: 1_760_000_000_000, type: "credential.updated", data: { integrationID: "opencode-go", credentialID: "crd_1" } }
      Effect.runSync(PubSub.publish(pubsub, event))
      await until(() => delivered.length > 0 ? true : undefined, "delivery")
      expect(delivered).toEqual([event])
      expect((await first).value).toMatchObject({ type: event.type, data: event.data })
      controller.abort()
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })
})

describe("OpenCode V2 TUI adapter", () => {
  function fakeV2Tui(rpc: Record<string, (input: unknown, options?: unknown) => Promise<unknown>>) {
    let layer: any
    const toasts: unknown[] = []
    const alerts: unknown[] = []
    const sizes: string[] = []
    const selects: any[] = []
    const answers: unknown[] = []
    const calls: Array<{ method: string; input: unknown; options: unknown }> = []
    const context = {
      location: { directory: "/work" },
      client: {
        rpc: (definition: unknown) => {
          expect(definition).toBe(GoAccountsRpc)
          return Object.fromEntries(Object.entries(rpc).map(([method, handler]) => [method, (input: unknown, options: unknown) => {
            calls.push({ method, input, options })
            return handler(input, options)
          }]))
        },
      },
      keymap: { layer(factory: () => unknown) { layer = factory() } },
      ui: {
        toast: { show(input: unknown) { toasts.push(input) } },
        dialog: {
          set(input: { size: string }) { sizes.push(input.size) },
          select: async (input: unknown) => {
            selects.push(input)
            const answer = answers.shift()
            // A function answer picks from the options the dialog was given.
            return typeof answer === "function" ? answer(input) : answer
          },
          alert: async (input: unknown) => { alerts.push(input) },
        },
      },
    }
    tuiPlugin.setup(context as never)
    const command = (slash: string) => layer.commands.find((candidate: any) => candidate.slash.name === slash)
    return { command, toasts, alerts, sizes, selects, answers, calls, get layer() { return layer } }
  }

  it("registers palette and slash commands and drives account edits through the RPC", async () => {
    const summary = { id: "abc", label: "Remote", role: "primary", keyHint: "...9876", active: true }
    const host = fakeV2Tui({
      list: async () => ({ accounts: [summary] }),
      setRole: async () => ({ account: { ...summary, role: "disabled" } }),
    })
    // The host hides base-mode layers where the prompt runs, so the layer must opt out.
    expect(host.layer.mode).toBe("global")
    expect(host.command("go-accounts")).toMatchObject({ id: "oc-go-multi-auth.accounts", palette: true, group: "OpenCode Go" })
    expect(host.command("go-usage")).toMatchObject({ id: "oc-go-multi-auth.usage", palette: true })

    host.answers.push(summary, "disabled", undefined)
    host.command("go-accounts").run()
    await until(() => host.selects.length === 3 ? true : undefined)
    expect(host.selects[0].options[0].title).toContain("Remote  [primary]  key ...9876  active in OpenCode")
    expect(host.selects[0].options[1].title).toContain("provider settings")
    expect(host.selects[1].options.map((role: any) => role.value)).toEqual(["primary", "overage_fallback", "disabled"])
    expect(host.calls[1]).toEqual({
      method: "setRole", input: { id: "abc", role: "disabled" }, options: { location: { directory: "/work" } },
    })
    expect(host.toasts).toEqual([{ variant: "success", message: "Remote: disabled" }])
  })

  it("keeps RPC exception text out of toasts and logs", async () => {
    const secret = "unsafe-secret-1234"
    const host = fakeV2Tui({ usage: async () => { throw new Error(secret) } })
    host.command("go-usage").run()
    await until(() => host.toasts[1])
    expect(host.toasts[1]).toMatchObject({ variant: "error" })
    const logs = readFileSync(join(tmpHome, ".config", "opencode", "oc-go-multi-auth.log"), "utf-8")
    expect(JSON.stringify([host.toasts, logs])).not.toContain(secret)
  })

  it("explains where to add a key and shows no usage list with no Go accounts", async () => {
    const host = fakeV2Tui({ list: async () => ({ accounts: [] }), usage: async () => ({ rows: [] }) })
    host.command("go-accounts").run()
    await until(() => host.alerts[0])
    host.command("go-usage").run()
    await until(() => host.alerts[1])
    expect(host.alerts[0]).toMatchObject({ message: expect.stringContaining("provider settings") })
    expect(host.alerts[1]).toMatchObject({ message: "No Go accounts configured." })
    expect(host.selects).toEqual([])
  })

  it("shows usage from the RPC in a wide dialog", async () => {
    const host = fakeV2Tui({
      usage: async () => ({
        rows: [{
          kind: "ok",
          index: 0,
          account: { label: "Work", role: "primary" },
          keyHint: "...77aa",
          payload: {
            rolling: { status: "ok", percent: 12, resetsAt: "2026-09-15T08:00:00.000Z" },
            weekly: { status: "ok", percent: 40, resetsAt: "2026-09-20T00:00:00.000Z" },
            monthly: { status: "ok", percent: 90, resetsAt: "2026-10-01T00:00:00.000Z" },
          },
        }],
      }),
    })
    host.answers.push((input: { options: Array<{ value: unknown }> }) => input.options[1].value, undefined)
    host.command("go-usage").run()
    await until(() => host.selects.length === 2 ? true : undefined, "usage list shown again after details")
    expect(host.selects[0].options.map((option: { title: string }) => option.title)).toEqual([
      "Aggregate  5-hour 88% left \u00b7 weekly 60% left \u00b7 monthly 10% left",
      "1. Work  [primary]  key ...77aa  remaining",
    ])
    expect(host.alerts).toEqual([{
      title: "1. Work  [primary]  key ...77aa  remaining - Enter back",
      message: expect.stringMatching(/^5-hour {3}12% used .*\n {3}weekly /),
    }])
    expect(host.sizes).toEqual(["xlarge", "xlarge", "xlarge"])
  })
})
