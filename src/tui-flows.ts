import type { AccountSummary } from "./accounts.js"
import type { AccountRole } from "./types.js"
import {
  EMPTY_USAGE_MESSAGE,
  formatAccountRow,
  formatAggregateUsage,
  type AccountUsageRow,
} from "./usage.js"

export interface SelectOption<Value> {
  title: string
  value: Value
  description?: string
}

export interface Dialogs {
  select<Value>(input: {
    title: string
    placeholder?: string
    options: SelectOption<Value>[]
    current?: Value
    wide?: boolean
  }): Promise<Value | undefined>
  alert(input: { title: string; message: string; wide?: boolean }): Promise<void>
  toast(input: { variant: "info" | "success" | "warning" | "error"; message: string; duration?: number }): void
}

export interface AccountBackend {
  list(): Promise<AccountSummary[]>
  setRole(id: string, role: AccountRole): Promise<AccountSummary>
  usage(): Promise<AccountUsageRow[]>
}

export const GO_ACCOUNTS_COMMAND = "go-accounts"
export const GO_ACCOUNTS_DESCRIPTION = "Change OpenCode Go account roles"
const LOADING_TOAST_DURATION_MS = 2_000

const ROLE_OPTIONS: SelectOption<AccountRole>[] = [
  { title: "primary", value: "primary", description: "Used first" },
  { title: "overage_fallback", value: "overage_fallback", description: "Used after every primary is unavailable" },
  { title: "disabled", value: "disabled", description: "Skip this account during rotation and usage checks" },
]

const KEY_HELP = "Add, remove or rename keys in OpenCode's provider settings."

export async function runAccountsFlow(dialogs: Dialogs, backend: AccountBackend) {
  while (true) {
    const accounts = await backend.list()
    if (!accounts.length) {
      await dialogs.alert({ title: "No OpenCode Go keys", message: KEY_HELP })
      return
    }
    const choice = await dialogs.select<AccountSummary | "help">({
      title: "OpenCode Go accounts - Enter change role; Esc close",
      placeholder: "Filter accounts",
      wide: true,
      options: [
        ...accounts.map((account) => ({
          title: `${account.label}  [${account.role}]  key ${account.keyHint}${account.active ? "  active in OpenCode" : ""}`,
          value: account,
        })),
        { title: KEY_HELP, value: "help" },
      ],
    })
    if (!choice) return
    if (choice === "help") {
      await dialogs.alert({ title: "Manage OpenCode Go keys", message: KEY_HELP })
      continue
    }
    const role = await dialogs.select<AccountRole>({
      title: `Role for ${choice.label}`, current: choice.role, options: ROLE_OPTIONS,
    })
    if (!role || role === choice.role) continue
    try {
      const updated = await backend.setRole(choice.id, role)
      dialogs.toast({ variant: "success", message: `${updated.label}: ${updated.role}` })
    } catch {
      dialogs.toast({ variant: "error", message: "Could not change the role. Check the account list and try again." })
    }
  }
}

/** Shows the aggregate and per-account quota; Enter opens details and returns to the list. */
export async function runUsageFlow(dialogs: Dialogs, backend: AccountBackend) {
  dialogs.toast({ variant: "info", message: "Loading OpenCode Go usage...", duration: LOADING_TOAST_DURATION_MS })
  const rows = await backend.usage()
  if (rows.length === 0) {
    await dialogs.alert({ title: "OpenCode Go usage - Esc close", message: EMPTY_USAGE_MESSAGE, wide: true })
    return
  }
  const entries = [formatAggregateUsage(rows), ...rows.map(formatAccountRow)]
  const options: SelectOption<{ title: string; message: string }>[] = entries.map((entry) => ({ title: entry.title, value: entry }))
  while (true) {
    const entry = await dialogs.select({
      title: "OpenCode Go usage - Up/Down, PgUp/PgDn, Home/End; Enter details; Esc close",
      placeholder: "Filter accounts",
      options,
      wide: true,
    })
    if (entry === undefined) return
    await dialogs.alert({ title: `${entry.title} - Enter back`, message: entry.message, wide: true })
  }
}
