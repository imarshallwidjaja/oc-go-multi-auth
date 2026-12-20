// OpenCode 2: one-time move of the 1.x plugin-owned account file into the
// host's own credential store. The old file is only read, never changed.
import { closeSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { isPoolMember, type RoleStore } from "./accounts.js"
import { log } from "./logger.js"
import { LEGACY_IMPORT_MARKER as MARKER, PROVIDER_ID } from "./opencode.js"
import type { AccountRole } from "./types.js"

type Context = Plugin.Context

interface LegacyImportResult {
  status: "imported" | "nothing_to_import" | "already_done" | "busy" | "unsupported" | "failed"
  imported: number
  existing: number
  restoredActive?: boolean
  message?: string
}

interface LegacyImportOptions {
  roles: RoleStore
  /** Returns a reason when the pool must stay out, such as a provider bound to another integration. */
  authorize: () => Promise<string | undefined>
  /** Defaults to the 1.x account file. */
  path?: string
}

/**
 * The credential active before the first connect.key of any run, `{ id: string | null }`
 * (null for an environment connection or none). Written once and removed after completion.
 */
const PRIOR_ACTIVE = "legacy-import-prior-active"
const LOCK_WAIT_MS = 2_000
const LOCK_POLL_MS = 25
/** 1.x held its lock for well under a second per edit; an older lock was left by a crashed process. */
const STALE_LOCK_MS = 30_000
const ROLE_STRENGTH: Record<AccountRole, number> = { primary: 2, overage_fallback: 1, disabled: 0 }

function legacyAccountsPath() {
  return join(process.env.HOME ?? "/root", ".config", "opencode", "opencode-go-accounts.json")
}

class ImportFailure extends Error {
  override name = "ImportFailure"
}

class LockBusy extends Error {
  override name = "LockBusy"
}

/** Host errors may echo request bodies, so only messages this module wrote are passed on. */
function safeError(error: unknown) {
  if (error instanceof ImportFailure) return error.message
  return error instanceof Error ? error.name : typeof error
}

/** `position` is the 1-based index of the account's first entry in the file; messages name accounts by it. */
type LegacyAccount = { key: string; label?: string; role: AccountRole; position: number }

/**
 * Reads the 1.x file with the 1.x reader's rules: an object with an `accounts`
 * array of objects holding a string `apiKey`; a role other than
 * overage_fallback is primary, and an account not enabled is disabled.
 * Returns undefined when the file does not exist. Keys are deduped by their
 * trimmed value, keeping the strongest role and the first non-empty label.
 * A label that contains any key from the file is dropped.
 */
function readLegacyFile(path: string): LegacyAccount[] | undefined {
  let raw: string
  try {
    raw = readFileSync(path, "utf-8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw new ImportFailure(`the legacy account file ${path} could not be read`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ImportFailure(`the legacy account file ${path} is not valid JSON; fix or remove it and restart`)
  }
  const accounts = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as { accounts?: unknown }).accounts
    : undefined
  if (!Array.isArray(accounts) || !accounts.every((account) =>
    typeof account === "object" && account !== null && typeof (account as { apiKey?: unknown }).apiKey === "string")) {
    throw new ImportFailure(`the legacy account file ${path} has an unexpected shape; fix or remove it and restart`)
  }
  const byKey = new Map<string, LegacyAccount>()
  for (const [index, account] of (accounts as Array<{ apiKey: string; label?: unknown; enabled?: unknown; role?: unknown }>).entries()) {
    const key = account.apiKey.trim()
    if (!key) continue
    const role: AccountRole = !account.enabled ? "disabled" : account.role === "overage_fallback" ? "overage_fallback" : "primary"
    const label = typeof account.label === "string" && account.label.trim() ? account.label.trim() : undefined
    const seen = byKey.get(key)
    if (!seen) {
      byKey.set(key, { key, label, role, position: index + 1 })
      continue
    }
    if (ROLE_STRENGTH[role] > ROLE_STRENGTH[seen.role]) seen.role = role
    seen.label ??= label
  }
  const result = [...byKey.values()]
  for (const account of result) {
    if (account.label && result.some(({ key }) => account.label!.includes(key))) account.label = undefined
  }
  return result
}

/**
 * Whether a lock was left by a process that died mid-edit: older than
 * STALE_LOCK_MS and naming no other live process. A lock without a readable
 * pid is judged by its age alone. This process's own pid is left over from an
 * earlier run: runs within a process are already serialized.
 */
function isStaleLock(lock: string) {
  let modified: number
  try {
    modified = statSync(lock).mtimeMs
  } catch (error) {
    // Released meanwhile: the next attempt can take it.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
  if (Date.now() - modified <= STALE_LOCK_MS) return false
  let pid: unknown
  try {
    pid = (JSON.parse(readFileSync(lock, "utf-8")) as { pid?: unknown })?.pid
  } catch {}
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return true
  try {
    process.kill(pid, 0)
  } catch (error) {
    // Only a permission refusal proves the process exists.
    return (error as NodeJS.ErrnoException).code !== "EPERM"
  }
  return false
}

/**
 * The 1.x lock convention: `<file>.lock` created exclusively. A stale lock
 * (see isStaleLock) is removed once; any other means another process is
 * editing the file.
 */
async function acquireLock(path: string) {
  const lock = `${path}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  let brokeStale = false
  while (true) {
    try {
      const fd = openSync(lock, "wx", 0o600)
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + "\n")
      } catch (error) {
        closeSync(fd)
        rmSync(lock, { force: true })
        throw error
      }
      closeSync(fd)
      return lock
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    if (!brokeStale && isStaleLock(lock)) {
      brokeStale = true
      log("warn", "legacy account import removed a stale lock", { path: lock })
      rmSync(lock, { force: true })
      continue
    }
    if (Date.now() >= deadline) throw new LockBusy()
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS))
  }
}

const running = new Map<string, Promise<LegacyImportResult>>()

/**
 * Moves the accounts of the 1.x account file into the host as key
 * credentials of the Go integration, once. Keys the host already holds are
 * not added again; each credential holding one gets the file's role unless a
 * role is already stored. A marker in the host's storage records completion;
 * it is written only when every key is matched to a credential, so an
 * interrupted run resumes on the next call. After completion, the credential
 * active before the first run is given back when an imported one took its
 * place; when there was none, or it no longer exists, the file's first
 * primary account is activated. Failed runs leave the active credential alone.
 *
 * Concurrent calls in one process share a run; other processes are excluded
 * by the 1.x lock file and get `busy`. Every outcome is logged here.
 */
export function importLegacyAccounts(ctx: Context, options: LegacyImportOptions): Promise<LegacyImportResult> {
  const path = options.path ?? legacyAccountsPath()
  let run = running.get(path)
  if (!run) {
    run = runImport(ctx, options, path).finally(() => running.delete(path))
    running.set(path, run)
  }
  return run
}

async function runImport(ctx: Context, options: LegacyImportOptions, path: string): Promise<LegacyImportResult> {
  const result = (status: LegacyImportResult["status"], message?: string): LegacyImportResult =>
    ({ status, imported: 0, existing: 0, ...(message === undefined ? {} : { message }) })

  const done = async () => (await ctx.storage.get(MARKER)) !== undefined
  const finish = async () => {
    await markDone(ctx)
    await forgetPrior(ctx)
  }

  try {
    if (await done()) return result("already_done")

    const preview = readLegacyFile(path)
    if (!preview || preview.length === 0) {
      await finish()
      log("info", "legacy account import found nothing to import", { path })
      return result("nothing_to_import")
    }

    const reason = await options.authorize()
    if (reason !== undefined) {
      log("warn", "legacy account import unsupported", { path, reason })
      return result("unsupported", reason)
    }

    let lock: string
    try {
      lock = await acquireLock(path)
    } catch (error) {
      if (error instanceof LockBusy) {
        const message = `the legacy account file ${path} is locked by an OpenCode 1.x edit or another OpenCode 2 import; `
          + `if you have confirmed that process has stopped, delete ${path}.lock`
        log("warn", "legacy account import postponed", { path, reason: message })
        return result("busy", message)
      }
      throw error
    }
    try {
      if (await done()) return result("already_done")
      // Re-read under the lock: a 1.x writer may have changed the file meanwhile.
      const accounts = readLegacyFile(path)
      if (!accounts || accounts.length === 0) {
        await finish()
        log("info", "legacy account import found nothing to import", { path })
        return result("nothing_to_import")
      }
      return await importUnderLock(ctx, options.roles, path, accounts)
    } finally {
      rmSync(lock, { force: true })
    }
  } catch (error) {
    const message = safeError(error)
    log("error", "legacy account import failed", { path, error: message })
    return result("failed", error instanceof ImportFailure ? message : `the legacy account import failed (${message}); it is retried on the next start`)
  }
}

const markDone = (ctx: Context) => ctx.storage.set(MARKER, { version: 1, completedAt: new Date().toISOString() })

async function forgetPrior(ctx: Context) {
  try {
    await ctx.storage.remove(PRIOR_ACTIVE)
  } catch (error) {
    log("warn", "legacy account import could not remove its saved active credential", { error: safeError(error) })
  }
}

/**
 * Imports under the lock. connect.key activates each credential it adds, so
 * the credential active before the first one is saved once, and the active
 * credential is settled only after a run completes; a failed run never touches
 * it. Accepted consequences: while an import stays incomplete the active
 * credential may be an imported key; a user's own activation of an imported
 * key during an interrupted import is undone once at completion; and if
 * settling fails after the marker is written, the active credential stays as is.
 */
async function importUnderLock(
  ctx: Context,
  roles: RoleStore,
  path: string,
  accounts: LegacyAccount[],
): Promise<LegacyImportResult> {
  // Trimmed key value -> listed pool-member credential ids holding it, from the latest listing.
  let held = new Map<string, string[]>()
  // Every listed credential, members or not: the prior one may be a sign-in or a shared credential.
  let credentials = new Set<string>()
  const keyOf = new Map<string, string>()
  const refresh = async () => {
    const { data } = await ctx.integration.get({ integrationID: PROVIDER_ID })
    const listed = data.connections.filter(isPoolMember)
    const next = new Map<string, string[]>()
    for (const connection of listed) {
      let key = keyOf.get(connection.id)
      if (key === undefined) {
        const value = await ctx.integration.connection.resolve(connection)
        key = value?.type === "key" ? value.key.trim() : ""
        keyOf.set(connection.id, key)
      }
      if (key) next.set(key, [...(next.get(key) ?? []), connection.id])
    }
    held = next
    credentials = new Set(data.connections.flatMap((connection) => connection.type === "credential" ? [connection.id] : []))
  }
  const assignRole = async (id: string, role: AccountRole) => {
    // A stored role is a later user edit; the file never overrides it.
    if (await roles.get(id) === undefined) await roles.set(id, role)
  }

  await refresh()
  // Older versions saved `{ id, settled }`; only `id` is read.
  let saved = await ctx.storage.get(PRIOR_ACTIVE) as { id?: string | null } | undefined
  let imported = 0
  let existing = 0
  try {
    for (const account of accounts) {
      const ids = held.get(account.key)
      if (ids) {
        for (const id of ids) await assignRole(id, account.role)
        existing++
        continue
      }
      if (saved === undefined) {
        const active = await ctx.integration.connection.active(PROVIDER_ID)
        saved = { id: active?.type === "credential" ? active.id : null }
        await ctx.storage.set(PRIOR_ACTIVE, saved as { id: string | null })
      }
      await ctx.integration.connect.key({ integrationID: PROVIDER_ID, key: account.key, label: account.label })
      await refresh()
      const matches = held.get(account.key) ?? []
      if (matches.length !== 1) {
        throw new ImportFailure(
          `the credential added for account ${account.position} of the legacy account file `
          + `was found ${matches.length} times instead of once; it is retried on the next start`,
        )
      }
      await assignRole(matches[0]!, account.role)
      imported++
    }
  } catch (error) {
    const counts = { imported, existing }
    const reason = error instanceof ImportFailure
      ? safeError(error)
      : `the legacy account import failed (${safeError(error)}); it is retried on the next start`
    log("error", "legacy account import failed", { path, ...counts, error: reason })
    return { status: "failed", ...counts, message: reason }
  }

  /**
   * Gives the user's active credential back after connect.key replaced it: the
   * saved one when it is still listed, else the file's first primary account.
   * Acts only while the active credential holds a file key; any other is a
   * choice made outside the import. Returns whether it activated a credential.
   */
  const settleActive = async (prior: string | undefined) => {
    await refresh()
    const fileIds = accounts.flatMap((account) => held.get(account.key) ?? [])
    let target = prior !== undefined && credentials.has(prior) ? prior : undefined
    for (const id of target === undefined ? fileIds : []) {
      if (await roles.get(id) === "primary") {
        target = id
        break
      }
    }
    // Read the active credential after the role lookups, so a switch made meanwhile is respected.
    const now = await ctx.integration.connection.active(PROVIDER_ID)
    if (now?.type !== "credential" || !fileIds.includes(now.id)) return false
    if (target === undefined || target === now.id) return false
    await ctx.credential.activate({ credentialID: target })
    return true
  }

  await markDone(ctx)
  let restoredActive: boolean | undefined
  let message: string | undefined
  // Only a run that saved a prior credential has connected anything that could replace it.
  if (saved !== undefined) {
    try {
      restoredActive = await settleActive(saved.id ?? undefined)
    } catch (error) {
      restoredActive = false
      message = "the import completed, but the previously active credential could not be given back"
      log("warn", "legacy account import could not restore the active credential", { error: safeError(error) })
    }
    await forgetPrior(ctx)
  }
  const counts = { imported, existing, ...(restoredActive === undefined ? {} : { restoredActive }) }
  log("info", "legacy accounts imported", { path, ...counts })
  return { status: "imported", ...counts, ...(message === undefined ? {} : { message }) }
}
