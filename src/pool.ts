import type { PenaltyClassification } from "./classification.js"
import { log } from "./logger.js"
import { USAGE_URL } from "./opencode.js"
import type { GoAccount } from "./types.js"
import {
  accountHasRemaining, callerAbortError, MAX_USAGE_BODY_BYTES, parseUsagePayload, raceAbort, readBoundedJson, type UsageFetch,
} from "./usage.js"

const USAGE_LOOKUP_TIMEOUT_MS = 750
const USAGE_CACHE_TTL_MS = 5_000
const NONE: ReadonlySet<string> = new Set()

/** One object per uninterrupted membership. A removed and re-added id gets a fresh object. */
export interface Member extends GoAccount {
  generation: number
  blocked: boolean
  cooldownUntil?: number
  advisoryAttempted?: boolean
  warned?: boolean
  cached?: { generation: number; expiresAt: number; eligible: boolean }
  lookup?: { generation: number; promise: Promise<boolean> }
}

export interface AdvisoryCandidate {
  readonly account: Member
  readonly generation: number
}

export interface Lease extends AdvisoryCandidate {
  readonly id: string
  readonly requestGeneration: number
}

export type AccountPool = ReturnType<typeof createAccountPool>

export function createAccountPool(options: { logger?: typeof log; now?: () => number; fetch?: UsageFetch } = {}) {
  const logger = options.logger ?? log
  const now = options.now ?? Date.now
  const useFetch = options.fetch ?? globalThis.fetch
  const lifecycle = new AbortController()
  let members = new Map<string, Member>()
  let order: Member[] = []
  let activeId: string | undefined
  let stickyId: string | undefined
  /** Set when the host's credentials could not be listed; selection waits for the next successful listing. */
  let suspended = false
  let nextRequestGeneration = 0
  let latestSuccessfulRequestGeneration = 0

  const enabled = (member: Member) => member.role !== "disabled"
  const owns = ({ account }: AdvisoryCandidate) => members.get(account.id) === account

  // Sort by credential id so relabeling or activating a key never reorders failover.
  function reconcile(accounts: GoAccount[], active?: string) {
    suspended = false
    const next = new Map<string, Member>()
    const previousActive = activeId ? members.get(activeId) : undefined
    const wasDisabled = previousActive && !enabled(previousActive)
    for (const account of [...accounts].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
      const existing = members.get(account.id)
      if (existing && existing.apiKey === account.apiKey) {
        existing.role = account.role
        existing.label = account.label
        next.set(account.id, existing)
      } else {
        next.set(account.id, { ...account, generation: 0, blocked: false })
      }
    }
    const removed = [...members.values()].filter((member) => next.get(member.id) !== member)
    members = next
    order = [...members.values()]
    activeId = active !== undefined && members.has(active) ? active : undefined
    const preferred = activeId ? members.get(activeId) : undefined
    const sticky = stickyId ? members.get(stickyId) : undefined
    if (preferred && enabled(preferred) && (preferred !== previousActive || wasDisabled)) {
      stickyId = preferred.id
      // Success from a request started before a host switch cannot undo the switch.
      latestSuccessfulRequestGeneration = nextRequestGeneration
    } else if (!sticky || !enabled(sticky)) {
      stickyId = (order.find((member) => member.role === "primary") ?? order.find(enabled))?.id
    }
    return removed
  }

  const isAvailable = (member: Member, time: number) => {
    if (!enabled(member) || member.blocked) return false
    if (member.cooldownUntil === undefined) return true
    if (member.cooldownUntil > time) return false
    member.cooldownUntil = undefined
    member.advisoryAttempted = false
    return true
  }

  function* startingAt(id?: string) {
    const start = Math.max(0, order.findIndex((member) => member.id === id))
    for (let offset = 0; offset < order.length; offset++) yield order[(start + offset) % order.length]
  }

  function firstAvailable(time: number, excluded: ReadonlySet<string> = NONE) {
    if (suspended) return
    let fallback: Member | undefined
    for (const member of startingAt(stickyId)) {
      if (excluded.has(member.id) || !isAvailable(member, time)) continue
      if (member.role === "primary") return member
      fallback ??= member
    }
    return fallback
  }

  function earliestCooldown() {
    let earliest: number | undefined
    for (const member of order) {
      if (!enabled(member) || member.blocked || member.cooldownUntil === undefined) continue
      earliest = Math.min(earliest ?? Infinity, member.cooldownUntil)
    }
    return earliest
  }

  /** When all are unavailable, probe the sticky key. Respect exclusions unless they cover every enabled key. */
  function probeCandidate(excluded: ReadonlySet<string> = NONE) {
    if (suspended) return
    let first: Member | undefined
    for (const member of startingAt(stickyId)) {
      if (!enabled(member)) continue
      if (!excluded.has(member.id)) return member
      first ??= member
    }
    return first
  }

  const coolingPrimary = (member: Member, excluded: ReadonlySet<string>, time: number) =>
    member.role === "primary" && !member.blocked && !member.advisoryAttempted && !excluded.has(member.id)
    && member.cooldownUntil !== undefined && member.cooldownUntil > time

  async function lookupUsage(account: Member) {
    const controller = new AbortController()
    const onDispose = () => controller.abort()
    lifecycle.signal.addEventListener("abort", onDispose)
    const timer = setTimeout(onDispose, USAGE_LOOKUP_TIMEOUT_MS)
    const { signal } = controller
    try {
      const response = await raceAbort(useFetch(new Request(USAGE_URL, {
        headers: { Authorization: `Bearer ${account.apiKey}` }, signal,
      })), signal)
      if (response.status !== 200) {
        if (response.body && !response.bodyUsed) void response.body.cancel().catch(() => {})
        return false
      }
      const json = await readBoundedJson(response, MAX_USAGE_BODY_BYTES, signal)
      const payload = json.ok && parseUsagePayload(json.value)
      if (!payload || members.get(account.id) !== account) return false
      if (payload.useBalance && !account.warned) {
        account.warned = true
        logger("warn", "OpenCode Go Use balance is enabled", { id: account.id })
      }
      return accountHasRemaining(payload)
    } catch {
      controller.abort()
      return false
    } finally {
      clearTimeout(timer)
      lifecycle.signal.removeEventListener("abort", onDispose)
    }
  }

  function getOrStartUsageLookup(account: Member) {
    const { generation, cached, lookup } = account
    if (cached?.generation === generation && cached.expiresAt > now()) return Promise.resolve(cached.eligible)
    if (lookup?.generation === generation) return lookup.promise
    const promise = lookupUsage(account).then((eligible) => {
      if (account.generation === generation && !lifecycle.signal.aborted) {
        account.cached = { generation, expiresAt: now() + USAGE_CACHE_TTL_MS, eligible }
      }
      return eligible
    }).finally(() => {
      if (account.lookup?.promise === promise) account.lookup = undefined
    })
    account.lookup = { generation, promise }
    return promise
  }

  async function selectAdvisoryPrimary(after: string, excluded: ReadonlySet<string> = NONE, signal: AbortSignal) {
    if (signal.aborted) throw callerAbortError(signal)
    const time = now()
    const candidates = [...startingAt(after)].filter((account) => coolingPrimary(account, excluded, time))
    const results = await Promise.all(candidates.map(async (account) => ({
      account, generation: account.generation, eligible: await raceAbort(getOrStartUsageLookup(account), signal),
    })))
    return results.find(({ account, generation, eligible }) =>
      eligible && account.generation === generation && coolingPrimary(account, excluded, now()))
  }

  function lease(account: Member): Lease {
    return { id: account.id, account, generation: account.generation, requestGeneration: ++nextRequestGeneration }
  }

  /** Claim synchronously after the final authorization wait. A newly available primary takes priority. */
  function claimCandidate(candidate: AdvisoryCandidate, excluded: ReadonlySet<string> = NONE) {
    const { account, generation } = candidate
    if (suspended || !owns(candidate) || account.generation !== generation || lifecycle.signal.aborted) return
    const time = now()
    if (firstAvailable(time, excluded)?.role === "primary" || !coolingPrimary(account, excluded, time)) return
    account.advisoryAttempted = true
    return lease(account)
  }

  function settleSuccess(settled: Lease) {
    const { account, generation, requestGeneration } = settled
    if (lifecycle.signal.aborted || !owns(settled) || account.generation !== generation) return false
    account.generation++
    // A successful last-resort probe clears the host warning, but retains
    // the pool's permanent block for ordinary selection.
    account.cooldownUntil = undefined
    account.advisoryAttempted = false
    if (enabled(account) && requestGeneration > latestSuccessfulRequestGeneration) {
      latestSuccessfulRequestGeneration = requestGeneration
      if (stickyId !== account.id) {
        logger("info", "sticky account replaced", { from: stickyId, to: account.id })
        stickyId = account.id
      }
    }
    return true
  }

  function settlePenalty(settled: Lease, classification: PenaltyClassification) {
    const { account, generation } = settled
    if (lifecycle.signal.aborted || !owns(settled) || account.generation !== generation) return false
    account.generation++
    if (classification.class === "auth") {
      account.blocked = true
      account.cooldownUntil = undefined
    } else {
      account.cooldownUntil = classification.cooldownUntil
    }
    return true
  }

  return {
    get members(): ReadonlyMap<string, Member> { return members },
    get activeId() { return activeId },
    get stickyId() { return stickyId },
    /** Whether the pool may select a key: listed, and holding an enabled one. */
    get enabled() { return !suspended && order.some(enabled) },
    get suspended() { return suspended },
    logger, now, signal: lifecycle.signal,
    reconcile, owns,
    /** Keeps every member's state but selects nothing until the next reconcile. */
    suspend() { suspended = true }, firstAvailable, earliestCooldown, probeCandidate,
    selectAdvisoryPrimary, claimCandidate, lease, settleSuccess, settlePenalty,
    dispose() { lifecycle.abort() },
  }
}
