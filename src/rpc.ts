// Portable JSON Schema for account management. No runtime dependency on the host.
import type { Rpc } from "@opencode/plugin/rpc"
import { ACCOUNT_ROLES } from "./types.js"

const role = { type: "string", enum: ACCOUNT_ROLES } as const

const accountSummary = {
  type: "object",
  properties: {
    id: { type: "string" },
    label: { type: "string" },
    role,
    keyHint: { type: "string" },
    active: { type: "boolean" },
  },
  required: ["id", "label", "role", "keyHint", "active"],
  additionalProperties: false,
} as const

const accountResult = {
  type: "object",
  properties: { account: accountSummary },
  required: ["account"],
  additionalProperties: false,
} as const

// Expected failures carry only a display-safe message.
const errors = {
  rejected: { type: "object", additionalProperties: false },
} as const

export const GoAccountsRpc = {
  id: "oc-go-multi-auth",
  methods: {
    list: {
      input: { type: "object" },
      output: {
        type: "object",
        properties: { accounts: { type: "array", items: accountSummary } },
        required: ["accounts"],
        additionalProperties: false,
      },
      errors,
    },
    setRole: {
      input: {
        type: "object",
        properties: { id: { type: "string" }, role },
        required: ["id", "role"],
        additionalProperties: false,
      },
      output: accountResult,
      errors,
    },
    usage: {
      input: { type: "object" },
      output: {
        type: "object",
        properties: { rows: { type: "array", items: { type: "object" } } },
        required: ["rows"],
        additionalProperties: false,
      },
      errors,
    },
  },
  events: {},
} as const satisfies Rpc.PortableDefinition

export type GoAccountsRpcDefinition = typeof GoAccountsRpc
