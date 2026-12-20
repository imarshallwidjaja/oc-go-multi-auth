export const ACCOUNT_ROLES = ["primary", "overage_fallback", "disabled"] as const
export type AccountRole = typeof ACCOUNT_ROLES[number]

export function isAccountRole(value: unknown): value is AccountRole {
  return ACCOUNT_ROLES.some((role) => role === value)
}

export interface GoAccount {
  readonly id: string
  readonly apiKey: string
  label?: string
  role: AccountRole
}
