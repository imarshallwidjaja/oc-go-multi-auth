import { beforeEach, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { RoleStore } from "../accounts"
import { importLegacyAccounts } from "../legacy-import"
import type { AccountRole } from "../types"

const GO = "opencode-go"

type Connection =
  | { type: "credential"; id: string; label: string; method: "key" | "oauth" | "external"; experimental?: { identity: string } }
  | { type: "env"; name: string }

/** In-memory host: connect.key adds a key credential and activates it, as OpenCode 2 does. */
function fakeHost(options: { active?: Connection; failConnectOn?: number; rejectKeys?: string[]; failActivate?: boolean } = {}) {
  const values = new Map<string, string>()
  const connections: Connection[] = []
  const storage = new Map<string, unknown>()
  let active: Connection | undefined = options.active
  let nextId = 1
  const calls = {
    connect: [] as Array<{ key: string; label?: string }>,
    activate: [] as string[],
    /** Whether the completion marker was stored at each activate call. */
    markedAtActivate: [] as boolean[],
  }
  const host = {
    values,
    connections,
    storage,
    calls,
    get active() { return active },
    set active(connection: Connection | undefined) { active = connection },
    addCredential(key: string, extra: Partial<Extract<Connection, { type: "credential" }>> = {}) {
      const id = `cred_${nextId++}`
      connections.push({ type: "credential", id, label: extra.label ?? "", method: "key", ...extra })
      values.set(id, key)
      return id
    },
    ctx: {
      storage: {
        get: async (key: string) => storage.get(key),
        set: async (key: string, value: unknown) => {
          storage.set(key, value)
        },
        remove: async (key: string) => { storage.delete(key) },
      },
      integration: {
        get: async ({ integrationID }: { integrationID: string }) => {
          expect(integrationID).toBe(GO)
          return { data: { connections: [...connections] } }
        },
        connect: {
          key: async (input: { integrationID: string; key: string; label?: string }) => {
            calls.connect.push({ key: input.key, label: input.label })
            if (options.failConnectOn === calls.connect.length || options.rejectKeys?.includes(input.key)) {
              throw new Error(`host rejected ${input.key}`)
            }
            await Promise.resolve()
            const id = host.addCredential(input.key, { label: input.label ?? "API key" })
            active = connections.find((c) => c.type === "credential" && c.id === id)
          },
        },
        connection: {
          active: async () => active,
          resolve: async (connection: Connection) => {
            if (connection.type !== "credential") return undefined
            const key = values.get(connection.id)
            return key === undefined ? undefined : { type: "key", key }
          },
        },
      },
      credential: {
        activate: async ({ credentialID }: { credentialID: string }) => {
          calls.activate.push(credentialID)
          calls.markedAtActivate.push(storage.has("legacy-import"))
          if (options.failActivate) throw new Error("activation refused")
          active = connections.find((c) => c.type === "credential" && c.id === credentialID)
        },
      },
    } as unknown as Plugin.Context,
  }
  return host
}

function memoryRoles(initial: Record<string, AccountRole> = {}) {
  const roles = new Map<string, AccountRole>(Object.entries(initial))
  const store: RoleStore = {
    get: async (id) => roles.get(id),
    set: async (id, role) => { roles.set(id, role) },
  }
  return { roles, store }
}

const allowed = async () => undefined

let dir: string
let path: string

function writeLegacy(accounts: unknown[]) {
  writeFileSync(path, JSON.stringify({ version: 1, accounts, rotationIndex: 0 }, null, 2))
}

function idsByKey(host: ReturnType<typeof fakeHost>) {
  const map: Record<string, string[]> = {}
  for (const c of host.connections) {
    if (c.type !== "credential") continue
    const key = host.values.get(c.id)!
    ;(map[key] ??= []).push(c.id)
  }
  return map
}

function logText() {
  const file = join(process.env.HOME!, ".config", "opencode", "oc-go-multi-auth.log")
  return existsSync(file) ? readFileSync(file, "utf-8") : ""
}

beforeEach(() => {
  mkdirSync(process.env.HOME!, { recursive: true })
  dir = mkdtempSync(join(process.env.HOME!, "legacy-"))
  path = join(dir, "opencode-go-accounts.json")
})

describe("importLegacyAccounts", () => {
  it("imports deduped keys with their roles and labels, then marks completion", async () => {
    writeLegacy([
      { apiKey: "sk-alpha", label: "Alpha", addedAt: 1, enabled: true, role: "primary" },
      { apiKey: "sk-beta", label: "  ", addedAt: 2, enabled: true, role: "overage_fallback" },
      { apiKey: "sk-gamma", label: "Gamma", addedAt: 3, enabled: false, role: "primary" },
      // Duplicate of beta: primary is stronger than overage_fallback.
      { apiKey: " sk-beta ", label: "Beta again", addedAt: 4, enabled: true, role: "primary" },
      // Duplicate of gamma, also disabled: stays disabled.
      { apiKey: "sk-gamma", addedAt: 5, enabled: false, role: "overage_fallback" },
    ])
    const host = fakeHost()
    const { roles, store } = memoryRoles()

    const result = await importLegacyAccounts(host.ctx, { roles: store, authorize: allowed, path })

    expect(result).toMatchObject({ status: "imported", imported: 3, existing: 0 })
    expect(host.calls.connect).toEqual([
      { key: "sk-alpha", label: "Alpha" },
      { key: "sk-beta", label: "Beta again" },
      { key: "sk-gamma", label: "Gamma" },
    ])
    const ids = idsByKey(host)
    expect(roles.get(ids["sk-alpha"]![0]!)).toBe("primary")
    expect(roles.get(ids["sk-beta"]![0]!)).toBe("primary")
    expect(roles.get(ids["sk-gamma"]![0]!)).toBe("disabled")
    expect(host.storage.get("legacy-import")).toMatchObject({ version: 1 })
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it("passes no label that contains a key from the file and names accounts by position", async () => {
    writeLegacy([
      { apiKey: "sk-first", label: "Work", addedAt: 1, enabled: true, role: "primary" },
      { apiKey: "sk-second", label: "pasted sk-first by mistake", addedAt: 2, enabled: true, role: "primary" },
      { apiKey: "sk-third", label: "Third sk-third", addedAt: 3, enabled: true, role: "primary" },
    ])
    const host = fakeHost({ failConnectOn: 3 })
    const before = logText().length

    const result = await importLegacyAccounts(host.ctx, { roles: memoryRoles().store, authorize: allowed, path })

    expect(host.calls.connect).toEqual([
      { key: "sk-first", label: "Work" },
      { key: "sk-second", label: undefined },
      { key: "sk-third", label: undefined },
    ])
    expect(result.status).toBe("failed")
    const written = logText().slice(before)
    expect(written).toContain("legacy account import failed")
    for (const text of [written, JSON.stringify(result)]) {
      expect(text).not.toContain("sk-")
      expect(text).not.toContain("Third")
    }
  })

  it("names the account by its file position when its new credential cannot be matched", async () => {
    writeLegacy([
      { apiKey: "sk-first", label: "Secret label", addedAt: 1, enabled: true, role: "primary" },
    ])
    const host = fakeHost()
    host.ctx.integration.connect.key = (async () => {}) as never

    const result = await importLegacyAccounts(host.ctx, { roles: memoryRoles().store, authorize: allowed, path })

    expect(result).toMatchObject({ status: "failed", message: expect.stringContaining("account 1 ") })
    expect(JSON.stringify(result)).not.toContain("Secret label")
    expect(host.storage.has("legacy-import")).toBe(false)
  })

  it("gives every native credential holding a file key the file's role unless one is stored", async () => {
    writeLegacy([{ apiKey: "sk-twice", addedAt: 1, enabled: true, role: "overage_fallback" }])
    const host = fakeHost()
    const edited = host.addCredential("sk-twice")
    const plain = host.addCredential("sk-twice")
    const { roles, store } = memoryRoles({ [edited]: "disabled" })

    const result = await importLegacyAccounts(host.ctx, { roles: store, authorize: allowed, path })

    expect(result).toMatchObject({ status: "imported", imported: 0, existing: 1 })
    expect(roles.get(edited)).toBe("disabled")
    expect(roles.get(plain)).toBe("overage_fallback")
  })

  it("passes no label when the only label is blank", async () => {
    writeLegacy([{ apiKey: "sk-solo", label: "   ", addedAt: 1, enabled: true, role: "overage_fallback" }])
    const host = fakeHost()
    const { roles, store } = memoryRoles()

    await importLegacyAccounts(host.ctx, { roles: store, authorize: allowed, path })

    expect(host.calls.connect).toEqual([{ key: "sk-solo", label: undefined }])
    expect(roles.get(idsByKey(host)["sk-solo"]![0]!)).toBe("overage_fallback")
  })

  it("keeps stored roles of keys the host already holds and fills in missing ones", async () => {
    writeLegacy([
      { apiKey: "sk-edited", addedAt: 1, enabled: true, role: "primary" },
      { apiKey: "sk-unset", addedAt: 2, enabled: false, role: "primary" },
    ])
    const host = fakeHost()
    const edited = host.addCredential("sk-edited")
    const unset = host.addCredential(" sk-unset ")
    const { roles, store } = memoryRoles({ [edited]: "overage_fallback" })

    const result = await importLegacyAccounts(host.ctx, { roles: store, authorize: allowed, path })

    expect(result).toMatchObject({ status: "imported", imported: 0, existing: 2 })
    expect(host.calls.connect).toEqual([])
    expect(roles.get(edited)).toBe("overage_fallback")
    expect(roles.get(unset)).toBe("disabled")
    expect(host.storage.has("legacy-import")).toBe(true)
  })

  it("does not count non-member credentials holding the same key", async () => {
    writeLegacy([{ apiKey: "sk-shared", addedAt: 1, enabled: true, role: "primary" }])
    const host = fakeHost()
    host.addCredential("sk-shared", { method: "oauth" })
    host.addCredential("sk-shared", { experimental: { identity: "corp" } })

    const result = await importLegacyAccounts(host.ctx, { roles: memoryRoles().store, authorize: allowed, path })

    expect(result).toMatchObject({ status: "imported", imported: 1, existing: 0 })
    expect(host.calls.connect).toEqual([{ key: "sk-shared", label: undefined }])
  })

  it("does nothing once the marker is stored", async () => {
    writeLegacy([{ apiKey: "sk-alpha", addedAt: 1, enabled: true, role: "primary" }])
    const host = fakeHost()
    host.storage.set("legacy-import", { version: 1, completedAt: "earlier" })

    const result = await importLegacyAccounts(host.ctx, { roles: memoryRoles().store, authorize: allowed, path })

    expect(result).toMatchObject({ status: "already_done", imported: 0, existing: 0 })
    expect(host.calls.connect).toEqual([])
    expect(host.storage.get("legacy-import")).toEqual({ version: 1, completedAt: "earlier" })
  })

  it("marks completion when there is no file or no accounts", async () => {
    const missing = fakeHost()
    expect(await importLegacyAccounts(missing.ctx, { roles: memoryRoles().store, authorize: allowed, path }))
      .toMatchObject({ status: "nothing_to_import" })
    expect(missing.storage.has("legacy-import")).toBe(true)

    writeLegacy([])
    const empty = fakeHost()
    expect(await importLegacyAccounts(empty.ctx, { roles: memoryRoles().store, authorize: allowed, path }))
      .toMatchObject({ status: "nothing_to_import" })
    expect(empty.storage.has("legacy-import")).toBe(true)
  })

  it.each([
    ["unparseable", "{ not json"],
    ["wrong shape", JSON.stringify({ version: 1, accounts: [{ label: "no key" }] })],
  ])("fails on a %s file without touching it or marking completion", async (_name, bytes) => {
    writeFileSync(path, bytes)
    const host = fakeHost()

    const result = await importLegacyAccounts(host.ctx, { roles: memoryRoles().store, authorize: allowed, path })

    expect(result.status).toBe("failed")
    expect(result.message).toContain(path)
    expect(host.storage.has("legacy-import")).toBe(false)
    expect(host.calls.connect).toEqual([])
    expect(readFileSync(path, "utf-8")).toBe(bytes)
    expect(readdirSync(dir)).toEqual(["opencode-go-accounts.json"])
  })

  it("reports busy while another process holds a fresh lock, and keeps the lock", async () => {
    writeLegacy([{ apiKey: "sk-alpha", addedAt: 1, enabled: true, role: "primary" }])
    writeFileSync(`${path}.lock`, "other\n")
    const host = fakeHost()

    const result = await importLegacyAccounts(host.ctx, { roles: memoryRoles().store, authorize: allowed, path })

    expect(result.status).toBe("busy")
    expect(result.message).toContain(`${path}.lock`)
    // Deleting the lock is safe only once its owner, a 1.x edit or another 2.x import, has stopped.
    expect(result.message).toContain("OpenCode 1.x")
    expect(result.message).toContain("OpenCode 2")
    expect(result.message).toContain("stopped")
    expect(host.calls.connect).toEqual([])
    expect(host.storage.has("legacy-import")).toBe(false)
    expect(readFileSync(`${path}.lock`, "utf-8")).toBe("other\n")
  })

  it.each([
    ["a live process", () => process.ppid, "busy"],
    ["a process that has exited", () => spawnSync("true").pid, "imported"],
    // Within one process the import is serialized already; its own pid is left over from an earlier run.
    ["this process", () => process.pid, "imported"],
    ["no process number the system accepts", () => 2 ** 40, "imported"],
  ])("treats a lock older than 30 seconds by whether %s holds it", async (_name, pid, expected) => {
    writeLegacy([{ apiKey: "sk-alpha", addedAt: 1, enabled: true, role: "primary" }])
    writeFileSync(`${path}.lock`, JSON.stringify({ pid: pid(), at: "earlier" }) + "\n")
    const old = new Date(Date.now() - 31_000)
    utimesSync(`${path}.lock`, old, old)

    const result = await importLegacyAccounts(fakeHost().ctx, { roles: memoryRoles().store, authorize: allowed, path })

    expect(result.status).toBe(expected)
    expect(existsSync(`${path}.lock`)).toBe(expected === "busy")
  })

  it.each([
    ["fresh", 0, "busy"],
    ["older than 30 seconds", 31_000, "imported"],
  ])("judges an unreadable %s lock by its age", async (_name, age, expected) => {
    writeLegacy([{ apiKey: "sk-alpha", addedAt: 1, enabled: true, role: "primary" }])
    const lock = `${path}.lock`
    writeFileSync(lock, JSON.stringify({ pid: process.ppid }) + "\n")
    const when = new Date(Date.now() - age)
    utimesSync(lock, when, when)
    chmodSync(lock, 0o000)

    const result = await importLegacyAccounts(fakeHost().ctx, { roles: memoryRoles().store, authorize: allowed, path })

    expect(result.status).toBe(expected)
    expect(existsSync(lock)).toBe(expected === "busy")
  })

  it("breaks a lock without a readable pid left behind for more than 30 seconds and imports", async () => {
    writeLegacy([{ apiKey: "sk-alpha", addedAt: 1, enabled: true, role: "primary" }])
    writeFileSync(`${path}.lock`, "crashed\n")
    const old = new Date(Date.now() - 31_000)
    utimesSync(`${path}.lock`, old, old)
    const host = fakeHost()

    const result = await importLegacyAccounts(host.ctx, { roles: memoryRoles().store, authorize: allowed, path })

    expect(result).toMatchObject({ status: "imported", imported: 1 })
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it("shares one run between concurrent calls in a process", async () => {
    writeLegacy([
      { apiKey: "sk-alpha", addedAt: 1, enabled: true, role: "primary" },
      { apiKey: "sk-beta", addedAt: 2, enabled: true, role: "primary" },
    ])
    const host = fakeHost()
    const { store } = memoryRoles()
    const options = { roles: store, authorize: allowed, path }

    const results = await Promise.all([1, 2, 3].map(() => importLegacyAccounts(host.ctx, options)))

    for (const result of results) expect(result).toMatchObject({ status: "imported", imported: 2 })
    expect(host.calls.connect.map((call) => call.key)).toEqual(["sk-alpha", "sk-beta"])
  })

  it("resumes after a failure midway without duplicating credentials", async () => {
    writeLegacy([
      { apiKey: "sk-alpha", addedAt: 1, enabled: true, role: "primary" },
      { apiKey: "sk-beta", addedAt: 2, enabled: true, role: "overage_fallback" },
      { apiKey: "sk-gamma", addedAt: 3, enabled: true, role: "primary" },
    ])
    const host = fakeHost({ failConnectOn: 2 })
    const { roles, store } = memoryRoles()
    const options = { roles: store, authorize: allowed, path }

    const first = await importLegacyAccounts(host.ctx, options)
    expect(first).toMatchObject({ status: "failed", imported: 1 })
    expect(first.message).not.toContain("sk-")
    expect(host.storage.has("legacy-import")).toBe(false)

    const second = await importLegacyAccounts(host.ctx, options)
    expect(second).toMatchObject({ status: "imported", imported: 2, existing: 1 })
    expect(Object.entries(idsByKey(host)).map(([key, ids]) => [key, ids.length]).sort())
      .toEqual([["sk-alpha", 1], ["sk-beta", 1], ["sk-gamma", 1]])
    expect(roles.get(idsByKey(host)["sk-beta"]![0]!)).toBe("overage_fallback")
    expect(host.storage.has("legacy-import")).toBe(true)
  })

  it.each([
    ["an API key credential", { method: "key" as const }],
    ["a sign-in that is not a rotation key", { method: "oauth" as const }],
  ])("gives back %s that was active before the import", async (_name, kind) => {
    writeLegacy([{ apiKey: "sk-new", addedAt: 1, enabled: true, role: "primary" }])
    const host = fakeHost()
    const prior = host.addCredential("prior-secret", kind)
    await host.ctx.credential.activate({ credentialID: prior })
    host.calls.activate.length = 0

    const result = await importLegacyAccounts(host.ctx, { roles: memoryRoles().store, authorize: allowed, path })

    expect(result).toMatchObject({ status: "imported", imported: 1, restoredActive: true })
    expect(host.calls.activate).toEqual([prior])
    expect(host.active).toMatchObject({ type: "credential", id: prior })
    expect([...host.storage.keys()]).toEqual(["legacy-import"])
  })

  it("gives back the credential active before the first run when a later run completes the import", async () => {
    writeLegacy([
      { apiKey: "sk-new", addedAt: 1, enabled: true, role: "primary" },
      { apiKey: "sk-later", addedAt: 2, enabled: true, role: "primary" },
    ])
    const host = fakeHost({ failConnectOn: 2 })
    const prior = host.addCredential("sk-prior")
    await host.ctx.credential.activate({ credentialID: prior })
    const options = { roles: memoryRoles().store, authorize: allowed, path }

    expect(await importLegacyAccounts(host.ctx, options)).toMatchObject({ status: "failed" })
    const second = await importLegacyAccounts(host.ctx, options)

    expect(second).toMatchObject({ status: "imported", imported: 1, existing: 1, restoredActive: true })
    expect(host.active).toMatchObject({ type: "credential", id: prior })
  })

  it("leaves the active credential to the host while a run fails", async () => {
    writeLegacy([
      { apiKey: "sk-one", addedAt: 1, enabled: true, role: "primary" },
      { apiKey: "sk-bad", addedAt: 2, enabled: true, role: "primary" },
    ])
    const host = fakeHost({ rejectKeys: ["sk-bad"] })
    const prior = host.addCredential("sk-prior")
    await host.ctx.credential.activate({ credentialID: prior })
    host.calls.activate.length = 0
    const options = { roles: memoryRoles().store, authorize: allowed, path }

    for (let start = 0; start < 2; start++) {
      const result = await importLegacyAccounts(host.ctx, options)
      expect(result.status).toBe("failed")
      expect(result.restoredActive).toBeUndefined()
    }

    expect(host.calls.activate).toEqual([])
    expect(host.active).toMatchObject({ type: "credential", id: idsByKey(host)["sk-one"]![0]! })
  })

  it.each([
    ["the saved prior credential was removed", () => ({ id: "cred_removed" })],
    ["an environment connection was active", undefined],
  ])("activates the file's first primary account when %s", async (_name, saved) => {
    writeLegacy([
      { apiKey: "sk-off", addedAt: 1, enabled: false, role: "primary" },
      { apiKey: "sk-main", addedAt: 2, enabled: true, role: "primary" },
      { apiKey: "sk-spare", addedAt: 3, enabled: true, role: "overage_fallback" },
    ])
    const host = fakeHost({ active: { type: "env", name: "OPENCODE_API_KEY" } })
    if (saved) host.storage.set("legacy-import-prior-active", saved())

    const result = await importLegacyAccounts(host.ctx, { roles: memoryRoles().store, authorize: allowed, path })

    const main = idsByKey(host)["sk-main"]![0]!
    expect(result).toMatchObject({ status: "imported", imported: 3, restoredActive: true })
    expect(host.calls.activate).toEqual([main])
    expect(host.active).toMatchObject({ type: "credential", id: main })
  })

  it("respects an unrelated credential the user activates while the fallback is chosen", async () => {
    writeLegacy([
      { apiKey: "sk-main", addedAt: 1, enabled: true, role: "primary" },
      { apiKey: "sk-spare", addedAt: 2, enabled: true, role: "overage_fallback" },
    ])
    const host = fakeHost({ active: { type: "env", name: "OPENCODE_API_KEY" } })
    const native = host.addCredential("sk-native")
    const { store } = memoryRoles()
    const roles: RoleStore = {
      ...store,
      async get(id) {
        // Once the import is marked complete, the fallback is being chosen.
        if (host.storage.has("legacy-import")) host.active = host.connections.find((c) => c.type === "credential" && c.id === native)
        return store.get(id)
      },
    }

    const result = await importLegacyAccounts(host.ctx, { roles, authorize: allowed, path })

    expect(result).toMatchObject({ status: "imported", restoredActive: false })
    expect(host.calls.activate).toEqual([])
    expect(host.active).toMatchObject({ type: "credential", id: native })
  })

  it("marks completion before it gives the active credential back", async () => {
    writeLegacy([{ apiKey: "sk-new", addedAt: 1, enabled: true, role: "primary" }])
    const host = fakeHost()
    const prior = host.addCredential("sk-prior")
    await host.ctx.credential.activate({ credentialID: prior })
    host.calls.markedAtActivate.length = 0

    await importLegacyAccounts(host.ctx, { roles: memoryRoles().store, authorize: allowed, path })

    expect(host.calls.markedAtActivate).toEqual([true])
  })

  it("completes the import when the active credential cannot be given back, and says so", async () => {
    writeLegacy([{ apiKey: "sk-new", addedAt: 1, enabled: true, role: "primary" }])
    const host = fakeHost({ active: { type: "credential", id: "cred_1", label: "", method: "key" }, failActivate: true })
    expect(host.addCredential("sk-prior")).toBe("cred_1")
    const before = logText().length
    const options = { roles: memoryRoles().store, authorize: allowed, path }

    const result = await importLegacyAccounts(host.ctx, options)

    expect(result).toMatchObject({ status: "imported", imported: 1, restoredActive: false, message: expect.stringContaining("could not") })
    expect([...host.storage.keys()]).toEqual(["legacy-import"])
    expect(logText().slice(before)).toContain("could not restore the active credential")
    expect(await importLegacyAccounts(host.ctx, options)).toMatchObject({ status: "already_done" })
    expect(host.calls.activate).toEqual(["cred_1"])
  })

  it("stays out when authorize gives a reason", async () => {
    writeLegacy([{ apiKey: "sk-alpha", addedAt: 1, enabled: true, role: "primary" }])
    const host = fakeHost()

    const result = await importLegacyAccounts(host.ctx, {
      roles: memoryRoles().store,
      authorize: async () => "opencode-go is bound to another integration",
      path,
    })

    expect(result).toMatchObject({ status: "unsupported", message: "opencode-go is bound to another integration" })
    expect(host.calls.connect).toEqual([])
    expect(host.storage.has("legacy-import")).toBe(false)
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it("keeps key text out of results, logs and the marker", async () => {
    writeLegacy([
      { apiKey: "sk-secret-one", label: "One", addedAt: 1, enabled: true, role: "primary" },
      { apiKey: "sk-secret-two", addedAt: 2, enabled: true, role: "primary" },
    ])
    const before = logText().length
    const failing = fakeHost({ failConnectOn: 2 })
    const options = { roles: memoryRoles().store, authorize: allowed, path }
    const results = [await importLegacyAccounts(failing.ctx, options), await importLegacyAccounts(failing.ctx, options)]

    const written = logText().slice(before)
    expect(written).toContain("legacy account import failed")
    expect(written).toContain("legacy accounts imported")
    for (const text of [written, JSON.stringify(results), JSON.stringify([...failing.storage.values()])]) {
      expect(text).not.toContain("sk-secret")
    }
  })
})
