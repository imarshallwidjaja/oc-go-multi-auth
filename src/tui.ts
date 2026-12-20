import type { Plugin as V2TuiPlugin } from "@opencode/plugin/tui"
import type { AccountSummary } from "./accounts.js"
import { GO_USAGE_COMMAND, GO_USAGE_DESCRIPTION, type AccountUsageRow } from "./usage.js"
import { log } from "./logger.js"
import { GoAccountsRpc } from "./rpc.js"
import {
  GO_ACCOUNTS_COMMAND,
  GO_ACCOUNTS_DESCRIPTION,
  runAccountsFlow,
  runUsageFlow,
  type AccountBackend,
  type Dialogs,
} from "./tui-flows.js"
const PLUGIN_ID = "oc-go-multi-auth"

function runDetached(name: string, flow: () => Promise<void>, onError: () => void) {
  void flow().catch(() => {
    log("error", `${name} failed`)
    onError()
  })
}

// OpenCode 2: promise dialogs and the plugin's RPC on the connected server,
// which may be remote.
function v2Dialogs(context: V2TuiPlugin.Context): Dialogs {
  const widen = (wide?: boolean) => {
    if (wide) context.ui.dialog.set({ size: "xlarge" })
  }
  return {
    select(input) {
      const pending = context.ui.dialog.select({
        title: input.title,
        placeholder: input.placeholder,
        current: input.current,
        options: input.options,
      })
      widen(input.wide)
      return pending
    },
    alert(input) {
      const pending = context.ui.dialog.alert({ title: input.title, message: input.message })
      widen(input.wide)
      return pending
    },
    toast: (input) => context.ui.toast.show(input),
  }
}

function v2Backend(context: V2TuiPlugin.Context): AccountBackend {
  const rpc = context.client.rpc(GoAccountsRpc)
  const options = context.location ? { location: { directory: context.location.directory } } : undefined
  return {
    async list() {
      return ((await rpc.list({}, options)) as { accounts: AccountSummary[] }).accounts
    },
    async setRole(id, role) {
      return ((await rpc.setRole({ id, role }, options)) as { account: AccountSummary }).account
    },
    async usage() {
      return ((await rpc.usage({}, options)) as { rows: AccountUsageRow[] }).rows
    },
  }
}

function setup(context: V2TuiPlugin.Context) {
  const dialogs = v2Dialogs(context)
  const backend = v2Backend(context)
  const usageFailed = () => context.ui.toast.show({ variant: "error", message: "Failed to load OpenCode Go usage." })
  // Layers default to the base input mode, which hides them where the prompt runs; global opts out.
  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: `${PLUGIN_ID}.usage`,
        title: GO_USAGE_DESCRIPTION,
        group: "OpenCode Go",
        palette: true,
        slash: { name: GO_USAGE_COMMAND },
        run() {
          runDetached("usage report", () => runUsageFlow(dialogs, backend), usageFailed)
        },
      },
      {
        id: `${PLUGIN_ID}.accounts`,
        title: GO_ACCOUNTS_DESCRIPTION,
        group: "OpenCode Go",
        palette: true,
        slash: { name: GO_ACCOUNTS_COMMAND },
        run() {
          runDetached("account management", () => runAccountsFlow(dialogs, backend), () => {
            dialogs.toast({ variant: "error", message: "Could not load OpenCode Go accounts." })
          })
        },
      },
    ],
  }))
}

export default {
  id: PLUGIN_ID,
  setup,
}
