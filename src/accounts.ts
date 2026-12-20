import type { Plugin } from "@opencode/plugin"
import { log } from "./logger.js"
import { LEGACY_IMPORT_MARKER, PROVIDER_ID } from "./opencode.js"
import { isAccountRole, type AccountRole, type GoAccount } from "./types.js"
import { maskApiKey } from "./usage.js"

type Context = Plugin.Context
type Connection = Awaited<ReturnType<Context["integration"]["get"]>>["data"]["connections"][number]
export type CredentialConnection = Extract<Connection, { type: "credential" }>

interface AccountListing {
  accounts: GoAccount[]
  connections: Map<string, CredentialConnection>
  activeId: string | undefined
}

export interface RoleStore {
  get(id: string): Promise<AccountRole | undefined>
  set(id: string, role: AccountRole): Promise<void>
}

export function createRoleStore(storage: Context["storage"]): RoleStore {
  const key = (id: string) => `role:${id}`
  return {
    async get(id) {
      const value = await storage.get(key(id))
      if (value === undefined || isAccountRole(value)) return value
      // Only an absent role defaults to primary. Park malformed entries until edited.
      log("warn", "invalid account role", { id })
      return "disabled"
    },
    set: (id, role) => storage.set(key(id), role),
  }
}

/**
 * The pool's trust boundary. resolve() accepts ids from *any* integration, so
 * only the Go integration's own key credentials may be resolved: never env
 * connections, shared sign-ins, or ids from events, RPC or stored metadata.
 */
export function isPoolMember(connection: Connection): connection is CredentialConnection {
  return connection.type === "credential" && connection.method === "key" && connection.experimental?.identity === undefined
}

let warnedUnroled = false

export async function readAccounts(ctx: Context, roles: RoleStore): Promise<AccountListing> {
  // Until the 1.x import completes, a credential without a role may be an imported overage
  // or disabled key whose role was not saved yet: keep it out of rotation.
  const imported = await ctx.storage.get(LEGACY_IMPORT_MARKER) !== undefined
  const unroled: AccountRole = imported ? "primary" : "disabled"
  const { data } = await ctx.integration.get({ integrationID: PROVIDER_ID })
  if (data.id !== PROVIDER_ID) throw new Error("Unexpected integration")
  const members = data.connections.filter(isPoolMember)
  const active = await ctx.integration.connection.active(PROVIDER_ID)
  const connections = new Map<string, CredentialConnection>()
  const resolved = await Promise.all(members.map(async (connection): Promise<GoAccount | undefined> => {
    const { id, label } = connection
    try {
      const value = await ctx.integration.connection.resolve(connection)
      if (value?.type !== "key") return
      const apiKey = value.key.trim()
      if (!apiKey || /[\r\n\0]/.test(apiKey)) return
      const stored = await roles.get(id)
      if (stored === undefined && !imported && !warnedUnroled) {
        warnedUnroled = true
        log("warn", "Go credentials without a role stay disabled until the 1.x account import completes")
      }
      const role = stored ?? unroled
      connections.set(id, connection)
      return { id, label, apiKey, role }
    } catch (error) {
      // A partial listing would drop this key's state; the caller treats the listing as unavailable.
      log("warn", "Go credential or role could not be read", { id })
      throw error
    }
  }))
  const accounts = resolved.filter((account) => account !== undefined)
  // A pasted key can also occur in a user-supplied label, including another account's.
  for (const account of accounts) {
    const label = account.label?.replace(/\s+/g, " ").trim()
    account.label = label && !accounts.some(({ apiKey }) => label.includes(apiKey)) ? label : "OpenCode Go"
  }
  const activeId = active?.type === "credential" && connections.has(active.id) ? active.id : undefined
  return { accounts, connections, activeId }
}

export function summarize(account: GoAccount, activeId: string | undefined) {
  return {
    id: account.id,
    label: account.label ?? "OpenCode Go",
    role: account.role,
    keyHint: maskApiKey(account.apiKey),
    active: account.id === activeId,
  }
}

export type AccountSummary = ReturnType<typeof summarize>
