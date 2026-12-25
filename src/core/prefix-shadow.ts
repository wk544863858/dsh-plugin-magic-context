/**
 * Pure shadow planning for the versioned memory overlay protocol.
 *
 * This tracker consumes the authoritative memory rows that recall actually
 * observed and asks: if these semantics were delivered as an immutable
 * generation, what would the next tail look like? It NEVER edits a request,
 * provider options, or the existing baseline renderer. Its result is counters
 * and hashes for the cost ledger only; overlay text is rendered transiently to
 * measure bytes/tokens and is not persisted or logged by this module.
 * See the "Shadow projection planning" section of README for the audit facts.
 */
import {
  diffProjection,
  logicalMemoryKey,
  memoryVersion,
  renderOverlay,
  sha256Hex,
  type DeliveredMemory,
  type ProjectionChange,
  type SemanticMemory,
} from './prefix-cache.ts'
import { estimateTokens } from './compartments.ts'

/** The visible row fields recall already puts in memory; no extra corpus query. */
export interface ProjectableMemoryRow {
  readonly id: number
  readonly projectPath: string
  readonly category: string
  readonly content: string
  readonly importance: number
  readonly shareable: boolean
}

/**
 * Convert recall's authoritative visible rows into lane-qualified semantic
 * memories. Rows suppressed by decay scoring stay in `eligibleRows` but are
 * marked retired here. Normal recall can omit a previously visible row when it
 * is deleted, superseded, expired or withdrawn; the projection diff turns that
 * absence into a hard retirement.
 */
export function semanticMemoriesFromRecall(
  rows: readonly ProjectableMemoryRow[],
  retiredIds: Iterable<number> = [],
): SemanticMemory[] {
  const retired = new Set(retiredIds)
  const seen = new Set<string>()
  const memories: SemanticMemory[] = []
  for (const row of rows) {
    const key = logicalMemoryKey('project', row.projectPath, row.id)
    if (seen.has(key)) continue
    seen.add(key)
    if (retired.has(row.id)) {
      memories.push({ key, state: 'retired', metadata: { reason: 'decay-archived' } })
      continue
    }
    memories.push({
      key,
      state: 'active',
      content: row.content,
      category: row.category,
      importance: row.importance,
      scope: row.shareable ? 'shared' : 'project',
      authority: row.projectPath,
    })
  }
  return memories.sort((left, right) => left.key.localeCompare(right.key))
}

export interface ShadowOperationCounts {
  readonly assert: number
  readonly correct: number
  readonly restore: number
  readonly retire: number
}

interface ShadowPlanBase {
  readonly sessionId: string
  readonly epoch: number
  readonly at: number
  readonly observed: number
  readonly ops: ShadowOperationCounts
  readonly changes: number
  readonly hardChanges: number
}

export interface ShadowSeedPlan extends ShadowPlanBase {
  readonly kind: 'seed'
}

export interface ShadowAppendPlan extends ShadowPlanBase {
  readonly kind: 'append'
  readonly hardChanges: 0
  readonly overlay: {
    readonly batchId: string
    readonly sha256: string
    readonly bytes: number
    readonly estTokens: number
    readonly budgetTokens: number
    /** Batch fits the budget AND the accumulated tail since the last seed/rebase fits too. */
    readonly withinBudget: boolean
    /** Estimated tokens accumulated in this epoch after adding this batch. */
    readonly tailEstTokens: number
  }
}

export type ShadowRebaseTrigger = 'hard-invalidation' | 'overlay-budget'

interface ShadowRebaseBase extends ShadowPlanBase {
  readonly kind: 'rebase'
  /**
   * Estimated overlay tokens accumulated since the last seed before this
   * rebase. For an overlay-budget rebase this includes the batch that crossed
   * the limit; a hard invalidation retires the previous tail without rendering.
   */
  readonly tailEstTokens: number
}

export interface ShadowHardRebasePlan extends ShadowRebaseBase {
  readonly trigger: 'hard-invalidation'
}

export interface ShadowBudgetRebasePlan extends ShadowRebaseBase {
  readonly trigger: 'overlay-budget'
  readonly batchEstTokens: number
  readonly budgetTokens: number
}

export type ShadowRebasePlan = ShadowHardRebasePlan | ShadowBudgetRebasePlan

export type ShadowProjectionPlan = ShadowSeedPlan | ShadowAppendPlan | ShadowRebasePlan

interface ShadowState {
  epoch: number
  delivered: Map<string, DeliveredMemory>
  /** Estimated overlay tokens accumulated in this epoch; planning state only. */
  tailEstTokens: number
}

function countOps(changes: readonly ProjectionChange[]): ShadowOperationCounts {
  const counts = { assert: 0, correct: 0, restore: 0, retire: 0 }
  for (const change of changes) counts[change.op] += 1
  return counts
}

function headsOf(memories: readonly SemanticMemory[]): Map<string, DeliveredMemory> {
  const heads = new Map<string, DeliveredMemory>()
  for (const memory of memories) {
    if (heads.has(memory.key)) throw new Error(`duplicate memory key in shadow authority view: ${memory.key}`)
    heads.set(memory.key, { version: memoryVersion(memory), state: memory.state })
  }
  return heads
}

/**
 * In-process, per-session shadow state. Bounded so a long-lived host cannot
 * accumulate unbounded sessions; the oldest observed session is forgotten and
 * simply seeded again on its next execute-band pass. State is intentionally not
 * restored from the production projection tables: a shadow observation must
 * never advance what a future strict delivery would consider already sent.
 */
export class ShadowProjectionTracker {
  private readonly sessions = new Map<string, ShadowState>()
  private readonly maxSessions: number
  private readonly maxTokens: number

  constructor(maxSessions = 256, maxTokens = 256) {
    if (!Number.isSafeInteger(maxSessions) || maxSessions < 1) throw new Error('shadow tracker maxSessions must be a positive integer')
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new Error('shadow tracker maxTokens must be a positive integer')
    this.maxSessions = maxSessions
    this.maxTokens = maxTokens
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  /** Whether this session has a seeded shadow view to compare a new observation against. */
  has(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  observe(
    sessionId: string,
    memories: readonly SemanticMemory[],
    at: number,
    budgetTokens = 2048,
  ): ShadowProjectionPlan | undefined {
    if (!Number.isFinite(at)) throw new Error('shadow observation time must be finite')
    const current = headsOf(memories)
    // Diff needs the full current semantic view, not just versions; rebuild a
    // lookup while keeping duplicate detection in headsOf above.
    const semanticByKey = new Map(memories.map(memory => [memory.key, memory]))
    const existing = this.sessions.get(sessionId)
    if (existing === undefined) {
      const state: ShadowState = { epoch: 1, delivered: current, tailEstTokens: 0 }
      this.sessions.delete(sessionId)
      this.sessions.set(sessionId, state)
      while (this.sessions.size > this.maxSessions) {
        const oldest = this.sessions.keys().next().value
        if (oldest === undefined) break
        this.sessions.delete(oldest)
      }
      return { kind: 'seed', sessionId, epoch: 1, at, observed: memories.length, ops: countOps([]), changes: 0, hardChanges: 0 }
    }
    // LRU touch.
    this.sessions.delete(sessionId)
    this.sessions.set(sessionId, existing)

    // `delivered` holds only version/state; use the actual semantic objects as
    // the "current" authority so assert/correct/restore/retire carry content.
    const changes = diffProjection(existing.delivered, semanticByKey)
    if (changes.length === 0) return undefined
    const ops = countOps(changes)
    const hardChanges = changes.filter(change => change.hardInvalidation).length
    if (hardChanges > 0) {
      const previousTail = existing.tailEstTokens
      existing.epoch += 1
      existing.delivered = current
      existing.tailEstTokens = 0
      return {
        kind: 'rebase', trigger: 'hard-invalidation', sessionId, epoch: existing.epoch, at, observed: memories.length,
        ops, changes: changes.length, hardChanges, tailEstTokens: previousTail,
      }
    }
    const fingerprint = sha256Hex(changes.map(change => `${change.key}@${change.version}`).join('\n')).slice(0, 16)
    const batchId = `shadow:${sha256Hex(sessionId).slice(0, 16)}:${String(existing.epoch)}:${fingerprint}`
    const text = renderOverlay(batchId, existing.epoch, changes)
    const bytes = Buffer.byteLength(text, 'utf8')
    const estTokens = estimateTokens(text)
    const tailEstTokens = existing.tailEstTokens + estTokens
    // The budget bounds the accumulated additive tail, not just one batch.
    // Crossing it plans a fresh epoch instead of appending without bound; the
    // new generation materializes the current view, so the tail resets to zero.
    if (tailEstTokens > budgetTokens) {
      existing.epoch += 1
      existing.delivered = current
      existing.tailEstTokens = 0
      return {
        kind: 'rebase', trigger: 'overlay-budget', sessionId, epoch: existing.epoch, at, observed: memories.length,
        ops, changes: changes.length, hardChanges: 0, tailEstTokens, batchEstTokens: estTokens, budgetTokens,
      }
    }
    existing.delivered = current
    existing.tailEstTokens = tailEstTokens
    return {
      kind: 'append', sessionId, epoch: existing.epoch, at, observed: memories.length, ops,
      changes: changes.length, hardChanges: 0,
      overlay: {
        batchId, sha256: sha256Hex(text), bytes, estTokens, budgetTokens,
        withinBudget: estTokens <= budgetTokens && tailEstTokens <= budgetTokens, tailEstTokens,
      },
    }
  }

  /** Number of tracked sessions (diagnostics/tests only). */
  size(): number {
    return this.sessions.size
  }
}
