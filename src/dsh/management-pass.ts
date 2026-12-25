/**
 * The management pass — everything the adapter does inside the execute band,
 * in one place, in Magic Context's order:
 *
 *   1. land queued ctx_reduce marks as `[dropped §N§]` placeholders;
 *   2. publish historian compartments as `[compacted §C<n>§]` range
 *      replacements (the digest itself travels in the baseline node);
 *   3. force reclaim when pressure reaches the force band;
 *   4. refresh the m[0]/m[1] baseline node — but ONLY when its rendered
 *      content actually changed (a no-op pass must not bust the cache);
 *   5. fire the historian out of band (it writes a store row; nothing on the
 *      wire changes because of it).
 *
 * All surface work happens here and only here: the execute band is the one
 * bust permission, and every step above is a durable mutation that spends it.
 */
import {
  BASELINE_FRAME,
  compactedPlaceholder,
  estimateTokens,
  findBaselineRange,
  renderBaseline,
  renderMemoryUpdates,
  stripBaseline,
  type Compartment,
  type MemoryUpdateLine,
} from '../core/compartments.ts'
import type { Journal } from '../core/journal.ts'
import { createHash } from 'node:crypto'
import type { MemoryFact } from '../core/memory-categories.ts'
import { renderMemoryLine, type MemoryRow, type ProfileRecallResult } from '../core/memory-bridge.ts'
import type { PassDecision, PressurePolicy } from '../core/policy.ts'
import type { AdapterStores, BaselineState } from '../core/stores.ts'
import type { PrefixCacheLedger } from '../core/prefix-cache.ts'
import { errText } from '../core/types.ts'
import { reclaimForEmergency } from './emergency.ts'
import { runHistorian, type HistorianDeps, type HistorianLlm } from './historian.ts'
import {
  dropPlaceholderContent,
  enumerateSurfaceNodes,
  enumerateSurfaceToolResults,
  magicContextSource,
  pairingClosedWindow,
  replaceSurfaceRange,
  replaceToolResultContent,
  syntheticNodeId,
  wireStrandedResults,
  type ContentBlock,
  type Session,
  type SessionSeq,
  type SurfaceNode,
} from './seams.ts'

export interface ManagementPassLogger {
  info(message: string): void
  warn(message: string): void
}

export interface ManagementPassInput {
  readonly session: Session
  readonly sessionId: string
  readonly stores: AdapterStores
  readonly policy: PressurePolicy
  readonly logger: ManagementPassLogger
  readonly pass: Extract<PassDecision, { kind: 'execute' }>
  readonly pressure: number | undefined
  /**
   * The reading behind `pressure` predates a change to the injected surface (a
   * compartment was stored, or the baseline was re-frozen). It is still the best
   * size signal the execute decision has — the host reports nothing newer — but
   * it must not drive a SECOND forced reclaim: the wire it measured no longer
   * exists, so dropping again spends content the agent may still need and buys
   * less than the percentage claims.
   *
   * Upstream MC fixed the same class in v0.49.49 (`usagePredatesHistoryChange`);
   * our version only guards the force band — the deadlock half of that fix does
   * not apply, because the adapter never refuses to send.
   */
  readonly pressureStale?: boolean
  /** Route + window facts for the historian's auxiliary call. */
  readonly route?: { provider: string; model: string }
  readonly contextWindow?: number
  /** The historian's seam; omitted disables historian firing (tests, hosts). */
  readonly historian?: { readonly llm: HistorianLlm; readonly now?: () => number; readonly route?: { provider: string; model: string }; readonly cacheTelemetry?: PrefixCacheLedger }
  /** Validation-period activity journal (optional). */
  readonly journal?: Journal
  /**
   * Observational prefix-cache and functional-cost ledger. Writes are wrapped:
   * telemetry can never change whether or how the baseline is delivered.
   */
  readonly cacheTelemetry?: PrefixCacheLedger
  /** Project memories to inject (already rendered, in MC render order). */
  readonly memories?: {
    readonly digest: string
    readonly lines: readonly string[]
    /** Memories written after the m[0] watermark → rendered in m[1]. */
    readonly newLines?: readonly string[]
    /** Ids of {@link newLines}, so `<memory-updates>` cannot duplicate them. */
    readonly newMemoryIds?: readonly number[]
    /**
     * Ids actually rendered in the m[0] baseline this pass (recall rows).
     * `<memory-updates>` announces only mutations whose target is one of
     * them — MC inject-compartments.ts:2843-2848 — so a budget-truncated
     * row never earns a phantom `<updated>`/`<removed>` pointer.
     */
    readonly baselineIds?: readonly number[]
    /**
     * A1: every currently-visible memory id (pre-budget) — MC's
     * `eligibleMemoryIds`. Supplied, `<memory-updates>` collects forced rows
     * (a superseded replacement, a visibility flip) up to
     * MAX_FORCED_MEMORIES_PER_DELTA and they render in `<new-memories>`
     * regardless of the delta budget.
     */
    readonly eligibleIds?: readonly number[]
    /** Visible rows themselves, for rendering the forced lines. */
    readonly eligibleRows?: readonly MemoryRow[]
  /**
   * Current visible memory max reported by recall. Persisted only when the
   * previous baseline has no watermark yet (the recalled pool was unfiltered);
   * an existing watermark is retained because recall already used it to decide
   * which rows belong to the digest and which ride `<new-memories>`.
   */
  readonly maxMemoryId?: number
  }
  /**
   * The non-additive change lane: Magic Context's `memory_mutation_log` delta
   * (read through `MemoryBridge.mutations`). Rendered as `<memory-updates>` in
   * the m[1] region; a HARD rebuild freezes the cursor and swallows the delta
   * into m[0], exactly like `maxMemoryId`.
   */
  readonly memoryUpdates?: {
    readonly updates: readonly MemoryUpdateLine[]
    /** `MAX(mutation id)` now — frozen as the cursor on a HARD rebuild. */
    readonly cursor?: number
    /** Epoch fingerprint; a change forces the HARD rebuild + cursor reset. */
    readonly projectEpochFingerprint?: string
  }
  /**
   * WP8: the user profile (`user_memories`, read through
   * `MemoryBridge.profileRecall`). It is the one global lane with no activation
   * rule, so it renders in m[0] above the project memories — and, unlike Magic
   * Context, a rewrite or a dismissal of a rendered row DOES fold m[0]: serving
   * a stale profile block forever is worse than one rebuild.
   */
  readonly profile?: ProfileRecallResult
  /** Historian fact promotion into the shared memory store (optional). */
  readonly memoryPromote?: (input: {
    readonly identity: string
    readonly facts: readonly MemoryFact[]
    readonly sessionId: string
  }) => {
    readonly inserted: ReadonlyArray<{ id: number; category: string }>
    readonly seenAgain: ReadonlyArray<{ id: number }>
    readonly skipped: ReadonlyArray<{ category: string; reason: string }>
  }
  /** The project identity facts belong to (required for promotion). */
  readonly memoryIdentity?: string
  /**
   * WP5: the `user` domain's candidate sink, handed to the historian. Present
   * only when the lane is switched on (`memory.global.user.collect`, default
   * off); the historian calls it after the compartment is durable and swallows
   * its failures, so a candidate problem can never cost a digest.
   */
  readonly profileCollect?: (input: {
    readonly sessionId: string
    readonly observations: readonly string[]
    readonly compartmentStart: number | null
    readonly compartmentEnd: number | null
  }) => { readonly inserted: number; readonly skipped: number } | void
  readonly now?: () => number
}

export interface ManagementPassResult {
  readonly landedDrops: readonly number[]
  readonly published: readonly number[]
  readonly forceDropped: number
  /** Stranded tool/results swept off the wire this pass (the iron-rule repair). */
  readonly wireRepaired: number
  readonly baselineUpdated: boolean
  readonly historianStarted: boolean
  /**
   * Net reclaim proof: the estimate of the whole current surface before and
   * after this pass. Without it a review can only show that reclaim ACTIONS
   * happened, never that the prompt actually got smaller.
   */
  readonly tokensBefore: number
  readonly tokensAfter: number
  /** Facts newly written to project memory during this pass's publishes. */
  readonly factsPromoted: number
  /** Facts that deduplicated against existing rows (seen_count bumped). */
  readonly factsSeenAgain: number
}

/** Estimated tokens of every current surface node (shared with the emergency
 * lane in index.ts — the #731 fit guard needs the whole-surface estimate). */
export function surfaceTokens(session: Session): number {
  return enumerateSurfaceNodes(session).reduce((total, node) => total + (node.hasText ? estimateTokens(node.text) : 0), 0)
}

/** The baseline block currently carried by a node, when it has one. */
function baselineBlockOf(text: string): string | undefined {
  const range = findBaselineRange(text)
  return range === undefined ? undefined : text.slice(range.start, range.end)
}

/** Compose the baseline block ahead of the node's own (baseline-free) content. */
function composeBaselineContent(node: SurfaceNode, block: string): ContentBlock[] {
  const stripped = stripBaseline(node.text)
  const content: ContentBlock[] = [{ type: 'text', text: block }]
  if (stripped.length > 0) content.push({ type: 'text', text: stripped })
  return content
}

/** Split stored compartments into the frozen m[0] set and the m[1] delta. */
export function splitBaselineSets(
  compartments: readonly Compartment[],
  state: BaselineState | undefined,
): { baseline: Compartment[]; delta: Compartment[] } {
  if (state === undefined) return { baseline: [...compartments], delta: [] }
  return {
    baseline: compartments.filter(compartment => compartment.createdAt <= state.frozenAt),
    delta: compartments.filter(compartment => compartment.createdAt > state.frozenAt),
  }
}

/**
 * Publish unlanded compartments: replace each covered span with one
 * `[compacted §C<n>§]` node citing the originals. A compartment whose covered
 * nodes are already shadowed is marked landed with seq 0 ("nothing to
 * replace") so the pass does not retry forever.
 */
/** The subset of the pass input the publish lane actually reads. */
type PublishCompartmentsInput = Pick<
  ManagementPassInput,
  'session' | 'sessionId' | 'stores' | 'policy' | 'journal' | 'now' | 'memoryPromote' | 'memoryIdentity'
>

function publishCompartments(input: PublishCompartmentsInput): {
  ids: number[]
  factsPromoted: number
  factsSeenAgain: number
} {
  const published: number[] = []
  let factsPromoted = 0
  let factsSeenAgain = 0
  const baselineNodeSeq = input.stores.baselineState(input.sessionId)?.nodeSeq
  for (const compartment of input.stores.listUnlandedCompartments(input.sessionId)) {
    const covered = new Set(compartment.coveredSeqs)
    // The host shadows every node in the POSITIONAL range between the two
    // endpoints, not the subset the compartment covered
    // (`host: packages/core/session/src/surface.ts:433`, asserted at `:363`).
    // Citing only the covered subset threw on the first node that had entered
    // the range since the compartment was drafted, and that threw the whole
    // pass — every pass, so nothing ever landed. Enumerate the live surface here
    // (the snapshot at the call site predates the previous replacement) and cite
    // the whole range.
    const live = enumerateSurfaceNodes(input.session)
    const positions: number[] = []
    live.forEach((node, index) => {
      if (covered.has(node.seq)) positions.push(index)
    })
    if (positions.length === 0 || (baselineNodeSeq !== undefined && covered.has(baselineNodeSeq))) {
      input.stores.markCompartmentLanded(input.sessionId, compartment.compartmentId, 0)
      continue
    }
    const rawFirst = positions[0] as number
    const rawLast = positions[positions.length - 1] as number
    // Drop placeholders re-sequence a result to the surface tail while its
    // tool_use stays inside the covered span; a range that cuts between them
    // strands the result and the next provider request fails validation
    // (live 2026-10-09). Widen to tool-pairing closure before cutting.
    const span = pairingClosedWindow(live, rawFirst, rawLast)
    const range = live.slice(span.first, span.last + 1)
    // m[0] is frozen at the head of the surface: folding it into a compartment
    // would leave the next refresh rewriting an unrelated `user` node as the
    // baseline. Defer instead; the guard clears once the surface moves on.
    if (baselineNodeSeq !== undefined && range.some(node => node.seq === baselineNodeSeq)) {
      input.journal?.warn(
        'compartment-published',
        `compartment §C${String(compartment.compartmentId)}§ deferred: its range now contains the m[0] baseline node`,
        {
          compartmentId: compartment.compartmentId,
          reason: 'baseline-in-range',
          nodes: range.length,
        },
        input.sessionId,
      )
      continue
    }
    // NOTE (2026-10-16): the fusion-v7 publish guard stood here (observe /
    // enforce over drift + no-gain verdicts). RETIRED by user decision: across
    // its whole observation window (2026-10-09 commit 96337e00b → 2026-10-16)
    // the journal recorded 0 `compartment-guard` hits against 58 clean
    // `compartment-published` rows, so even `enforce` would never have acted —
    // zero benefit, one more way to hold up a publish. The positional range +
    // pairing closure above remains the whole landing discipline.
    const first = range[0] as SurfaceNode
    const last = range[range.length - 1] as SurfaceNode
    // A host validator refusal here (2026-10-08 live incident: the pre-fix
    // shadow list missed range entrants, 69 journal errors across 2 sessions —
    // the same poisoned draft threw on EVERY pass) must be terminal for THIS
    // draft, never a retry loop, and must never starve the drafts behind it:
    // retire it as rejected (covered claims stay claimed, no re-digest flood;
    // the span stays on the wire, honestly) and let the loop move on.
    let landedSeq: SessionSeq
    try {
      landedSeq = replaceSurfaceRange(
        input.session,
        first.seq,
        last.seq,
        [{ type: 'text', text: compactedPlaceholder(compartment.compartmentId) }],
        range.map(node => node.seq),
        syntheticNodeId(`mc-compacted-${String(compartment.compartmentId)}`),
        magicContextSource(
          `Magic Context · compartment §C${String(compartment.compartmentId)}§ replaced ${String(range.length)} node(s) on the wire`,
        ),
      )
    } catch (error) {
      input.stores.markCompartmentRejected(input.sessionId, compartment.compartmentId, 'replace-failed')
      input.journal?.error(
        'compartment-published',
        `compartment §C${String(compartment.compartmentId)}§ replace refused; retired as rejected (span stays on the wire)`,
        {
          compartmentId: compartment.compartmentId,
          reason: 'replace-failed',
          nodes: range.length,
          error: errText(error),
        },
        input.sessionId,
      )
      continue
    }
    input.stores.markCompartmentLanded(input.sessionId, compartment.compartmentId, landedSeq)
    published.push(compartment.compartmentId)
    input.journal?.info(
      'compartment-published',
      `compartment §C${String(compartment.compartmentId)}§ replaced ${String(range.length)} nodes on the wire`,
      {
        compartmentId: compartment.compartmentId,
        nodes: range.length,
        coveredTokens: compartment.coveredTokens,
        estTokensReclaimed: range.reduce((total, node) => total + estimateTokens(node.text), 0),
        nodeSeq: landedSeq,
        importance: compartment.importance,
        ...((span.first !== rawFirst || span.last !== rawLast)
          ? { pairingClosure: { rawFirst, rawLast, first: span.first, last: span.last } }
          : {}),
      },
      input.sessionId,
    )
    // Magic Context promotes the compartment's facts in the same publish step
    // (`compartment-runner-incremental.ts:1077`). Ours is not one SQLite
    // transaction (the compartment store and the memory store are different
    // databases and different owners), so a failure is journaled and the facts
    // stay durably in the compartment row for a later retry — reclaim must not
    // stall on a memory problem.
    if (input.memoryPromote !== undefined && input.memoryIdentity !== undefined && compartment.facts.length > 0) {
      try {
        const outcome = input.memoryPromote({
          identity: input.memoryIdentity,
          facts: compartment.facts,
          sessionId: input.sessionId,
        })
        factsPromoted += outcome.inserted.length
        factsSeenAgain += outcome.seenAgain.length
        input.journal?.info(
          'memory-promote',
          `promoted ${String(outcome.inserted.length)} fact(s) into project memory`
            + `${outcome.seenAgain.length > 0 ? `, ${String(outcome.seenAgain.length)} already known` : ''}`,
          {
            compartmentId: compartment.compartmentId,
            identity: input.memoryIdentity,
            inserted: outcome.inserted.map(row => ({ id: row.id, category: row.category })),
            seenAgain: outcome.seenAgain.map(row => row.id),
            skipped: outcome.skipped,
          },
          input.sessionId,
        )
      } catch (error) {
        const detail = errText(error)
        input.journal?.error('error', `memory promotion failed: ${detail}`, {
          scope: 'memory-promote',
          detail,
          compartmentId: compartment.compartmentId,
        }, input.sessionId)
      }
    }
  }
  return { ids: published, factsPromoted, factsSeenAgain }
}

/**
 * Publish ready compartments OUTSIDE a management pass — the provider-overflow
 * path (index.ts `agent/request-error`) lands the bank before it drops tool
 * results: one replacement reclaims a whole digested span, an emergency drop
 * only individual tool results, and the request has already failed once, so
 * the bust cannot lose more than the failed retry did.
 *
 * The request-error lane is a forced execute band in everything but name —
 * the same exception family as the wire-repair iron rule (the provider
 * rejected the wire as-is). Same surface discipline as the pass's publish
 * lane (pairing closure, m[0]-baseline defer). NO baseline refresh and NO
 * fact promotion here: both belong to the next execute pass, the facts stay
 * durable in the compartment row, and the promotion retry is idempotent
 * (seen-again dedup).
 */
export function publishReadyCompartments(
  input: Pick<ManagementPassInput, 'session' | 'sessionId' | 'stores' | 'policy' | 'journal' | 'now'>,
): { ids: number[] } {
  return { ids: publishCompartments(input).ids }
}

/**
 * Refresh the baseline node: the first current `user` node carries the
 * m[0]/m[1] block ahead of its own content. Returns whether the surface
 * changed. A HARD rebuild (no state yet, route change, memory-digest change)
 * freezes m[0] again and empties the delta; otherwise the delta grows.
 */
function refreshBaseline(
  input: ManagementPassInput,
  nodes: readonly SurfaceNode[],
): boolean {
  const now = input.now?.() ?? Date.now()
  const compartments = input.stores.listCompartments(input.sessionId)
  const memories = input.memories
  const profile = input.profile
  const updates = input.memoryUpdates
  const previous = input.stores.baselineState(input.sessionId)
  const routeChanged = previous !== undefined
    && (previous.provider !== input.route?.provider || previous.model !== input.route?.model)
  // v10 wrote `""` for an empty pool; current recall uses SHA-1 of the empty
  // list. Both name the same frozen set. Normalize only the legacy sentinel
  // for comparison: a genuinely different non-empty pool still forces HARD.
  const emptyMemoriesDigest = createHash('sha1').update('').digest('hex')
  const canonicalMemoriesDigest = (digest: string): string => digest === '' ? emptyMemoriesDigest : digest
  const memoriesChanged = previous !== undefined
    && previous.memoriesDigest !== undefined
    && memories !== undefined
    && canonicalMemoriesDigest(previous.memoriesDigest) !== canonicalMemoriesDigest(memories.digest)
  // The external-writer signal: Magic Context bumps
  // `project_state.project_memory_epoch` when an external edit (or a domain
  // /identity change) invalidates a running session's snapshot. Both the m[0]
  // pool AND the mutation cursor were built against the old epoch, so this is
  // a HARD rebuild — reusing the old cursor would render a misaligned delta.
  const epochChanged = previous !== undefined
    && previous.projectEpochFingerprint !== undefined
    && updates?.projectEpochFingerprint !== undefined
    && previous.projectEpochFingerprint !== updates.projectEpochFingerprint
  // One-time upgrade fold: a baseline written before the cursor column existed
  // cannot order its delta, so the first pass that actually has pending change
  // rows folds them into m[0] and stamps the cursor instead of rendering a
  // delta read from zero.
  const cursorUpgrade = previous !== undefined
    && previous.maxMemoryMutationId === undefined
    && updates !== undefined
    && updates.updates.length > 0
  // WP8: the profile's fold trigger. An entry ABOVE the frozen watermark is an
  // addition and rides m[1] without touching the prefix. A row AT or below it
  // being rewritten or dismissed changes the digest — and here, unlike Magic
  // Context whose version bump deliberately never folded m[0], the stale block
  // is rebuilt: a profile the agent keeps reading after it was retracted is
  // worse than one cache bust. The `''` sentinel recorded by an emptying fold
  // keeps a switched-off profile from rebuilding on every later pass.
  const profileChanged = previous !== undefined && (
    profile === undefined
      ? previous.profileM0Digest !== undefined && previous.profileM0Digest !== ''
      : previous.profileM0Digest === undefined
        ? true
        : previous.profileM0Digest !== profile.digest
  )
  const hard = previous === undefined || routeChanged || memoriesChanged || epochChanged || cursorUpgrade || profileChanged
  // Freeze targets for a HARD fold. Falling back to the previous values keeps a
  // pass that has no mutation lane (bridge unavailable) from rewinding them.
  const frozenCursor = updates?.cursor ?? previous?.maxMemoryMutationId
  const frozenEpochFingerprint = updates?.projectEpochFingerprint ?? previous?.projectEpochFingerprint
  // The recalled digest above was computed with the INCOMING watermark:
  // undefined means every visible row entered the pool; a number means rows
  // above it stayed in `<new-memories>`. Advancing the watermark to the current
  // max on this HARD pass would claim those additions are in the pool even
  // though neither the digest nor `memories.lines` included them. The next
  // pass would then see a "changed" digest and immediately HARD rebuild again.
  // Freeze the watermark that actually produced this digest. On a first /
  // legacy baseline with no incoming watermark, every visible row was already
  // in the pool, so freezing the current max is consistent.
  const frozenMemoryWatermark = previous?.maxMemoryId === undefined
    ? memories?.maxMemoryId
    : previous.maxMemoryId
  const state: BaselineState = hard
    ? {
      sessionId: input.sessionId,
      epoch: (previous?.epoch ?? 0) + 1,
      ...previous?.nodeSeq === undefined ? {} : { nodeSeq: previous.nodeSeq },
      ...input.route === undefined ? {} : { provider: input.route.provider, model: input.route.model },
      frozenAt: now,
      ...memories === undefined ? {} : { memoriesDigest: memories.digest },
      // Never advance beyond the rows whose digest was actually frozen here.
      ...frozenMemoryWatermark === undefined ? {} : { maxMemoryId: frozenMemoryWatermark },
      // WP8: the profile freeze. The digest recorded is the FOLD digest (every
      // active row), because this fold renders the whole profile and the next
      // pass's pool is exactly that set — recording the pool digest here would
      // buy a second, useless rebuild.
      profileM0Digest: profile?.foldDigest ?? '',
      ...profile === undefined
        ? previous?.profileWatermark === undefined ? {} : { profileWatermark: previous.profileWatermark }
        : { profileWatermark: profile.currentMaxId },
      // Same rule for the mutation cursor (§7.5 step 4): folding m[0] bakes the
      // pending updates in, so the `<memory-updates>` block disappears.
      ...frozenCursor === undefined ? {} : { maxMemoryMutationId: frozenCursor },
      ...frozenEpochFingerprint === undefined ? {} : { projectEpochFingerprint: frozenEpochFingerprint },
      updatedAt: now,
    }
    : { ...(previous as BaselineState), updatedAt: now }

  const sets = hard
    ? { baseline: compartments, delta: [] as Compartment[] }
    : splitBaselineSets(compartments, previous)
  // A1 (MC inject-compartments.ts:2822-2869): collect the forced ids first,
  // render their lines from the eligible rows, and hand both to renderBaseline.
  const forcedRender = renderMemoryUpdates(hard ? [] : updates?.updates ?? [], {
    ...memories?.newMemoryIds === undefined ? {} : { renderedIds: new Set(memories.newMemoryIds) },
    ...memories?.baselineIds === undefined ? {} : { baselineIds: new Set(memories.baselineIds) },
    ...memories?.eligibleIds === undefined ? {} : { eligibleIds: new Set(memories.eligibleIds) },
  })
  const forcedRowsById = new Set((memories?.eligibleRows ?? []).map(row => row.id))
  const forcedMemoryLines = forcedRender.forcedMemoryIds
    .filter(id => forcedRowsById.has(id))
    .map(id => renderMemoryLine((memories?.eligibleRows ?? []).find(row => row.id === id)!))
  // WP8: a HARD fold swallows the profile delta (the whole profile becomes
  // m[0]); a soft pass renders the pool in m[0] and the new entries in m[1].
  const profilePoolLines = hard
    ? [...(profile?.lines ?? []), ...(profile?.newLines ?? [])]
    : profile?.lines ?? []
  const profileDeltaLines = hard ? [] : profile?.newLines ?? []
  const renderInput = {
    // A generation renders its age headers and decay tiers at its own frozen
    // clock. Using wall time here made an otherwise identical m[0] drift at
    // minute boundaries (and even change tiers while idle), rewriting the
    // early baseline node and invalidating the provider prefix. A HARD pass
    // freezes at `now`; a soft pass keeps the previous freeze point. The live
    // clock is still used below for the zero-cost counterfactual estimate.
    now: hard ? now : previous?.frozenAt ?? now,
    baseline: sets.baseline,
    delta: sets.delta,
    memories: memories?.lines ?? [],
    ...profilePoolLines.length === 0 ? {} : { profileLines: profilePoolLines },
    ...profileDeltaLines.length === 0 ? {} : { newProfileLines: profileDeltaLines },
    ...memories?.newLines === undefined ? {} : { newMemories: memories.newLines },
    ...memories?.newMemoryIds === undefined ? {} : { newMemoryIds: memories.newMemoryIds },
    ...memories?.baselineIds === undefined ? {} : { baselineIds: memories.baselineIds },
    ...memories?.eligibleIds === undefined ? {} : { eligibleIds: memories.eligibleIds },
    ...(forcedMemoryLines.length > 0 ? { forcedMemoryLines } : {}),
    // A HARD fold swallows the delta: the changes are part of the rebuilt m[0].
    // Otherwise the pending (post-cursor) changes render in m[1].
    ...hard || updates === undefined ? {} : { memoryUpdates: updates.updates },
    budgetTokens: input.policy.baselineTokens,
  } as const
  const block = renderBaseline(renderInput)
  if (block.length === 0) return false

  // The baseline rides the first ordinary user node — never a compaction
  // checkpoint (host or engine). Attaching it to a checkpoint let that
  // checkpoint's own text ride inside m[0] forever: every later refresh
  // re-emitted the foreign summary and rewrote the node, and the GUI lost the
  // card it correlates by `source.kind === 'compact-checkpoint'` + compactionId.
  const target = nodes.find(node => node.role === 'user' && node.sourceKind !== 'compact-checkpoint')
  if (target === undefined) return false
  const recordTelemetry = (write: () => void): void => {
    try { write() } catch { /* observational only: baseline delivery must never depend on it */ }
  }
  const hardReasons = [
    ...previous === undefined ? ['first-baseline'] : [],
    ...routeChanged ? ['route-changed'] : [],
    ...memoriesChanged ? ['memory-digest-changed'] : [],
    ...epochChanged ? ['project-epoch-changed'] : [],
    ...cursorUpgrade ? ['mutation-cursor-upgrade'] : [],
    ...profileChanged ? ['profile-digest-changed'] : [],
  ]
  const telemetry = input.cacheTelemetry
  if (telemetry !== undefined) {
    const eventKey = `${input.sessionId}:${String(now)}:${String(target.seq)}`
    const identical = baselineBlockOf(target.text) === block
    recordTelemetry(() => telemetry.recordPolicy({
      eventId: `baseline:${eventKey}`,
      sessionId: input.sessionId,
      epoch: hard ? (previous?.epoch ?? 0) + 1 : previous?.epoch,
      category: 'baseline-refresh',
      choice: identical ? 'noop-identical' : hard ? 'hard' : 'soft',
      reason: identical ? 'byte-identical' : hard ? hardReasons.join(',') : 'delta-changed',
      decidedAt: now,
      ref: `seq:${String(target.seq)}`,
      data: {
        reasons: hardReasons,
        bytes: block.length,
        estTokens: estimateTokens(block),
        memories: { rows: memories?.lines.length ?? 0, newRows: memories?.newLines?.length ?? 0 },
        profile: { rows: profile?.rows.length ?? 0, newRows: profile?.newRows?.length ?? 0 },
        compartments: { baseline: sets.baseline.length, delta: sets.delta.length },
      },
    }))
    recordTelemetry(() => telemetry.transition({
      sessionId: input.sessionId,
      epoch: hard ? (previous?.epoch ?? 0) + 1 : previous?.epoch,
      kind: 'baseline.render',
      reason: identical ? 'unchanged' : hard ? `hard:${hardReasons.join(',')}` : 'soft:delta-changed',
      at: now,
      data: { estimatedTokens: estimateTokens(block), mode: hard ? 'hard' : 'soft' },
    }))
    // Zero-model-cost counterfactual: keep the current inputs but evaluate the
    // age/tier clock at the existing freeze point. This is what a frozen
    // snapshot would retain until a planned rebase, versus live decay today.
    const frozenEstimate = estimateTokens(block)
    const liveEstimate = estimateTokens(renderBaseline({ ...renderInput, now }))
    const overlayLines = [
      ...(memories?.newLines ?? []),
      ...(profile?.newLines ?? []),
    ]
    recordTelemetry(() => telemetry.recordShadowCost({
      attemptId: `shadow:render:${eventKey}`,
      sessionId: input.sessionId,
      epoch: hard ? (previous?.epoch ?? 0) + 1 : previous?.epoch,
      at: now,
      actualSnapshotTokens: frozenEstimate,
      actualOverlayTokens: overlayLines.length === 0 ? 0 : estimateTokens(overlayLines.join('\n')),
      actualTotalEstimate: frozenEstimate,
      compressedCounterfactualTokens: liveEstimate,
      duplicateOverlayTokens: 0,
      frozenOverheadTokens: Math.max(0, frozenEstimate - liveEstimate),
    }))
  }
  if (baselineBlockOf(target.text) === block) {
    // Byte-identical: no durable mutation, no priced bust (MC's defer pass).
    if (state.nodeSeq !== target.seq || state.updatedAt !== previous?.updatedAt) {
      input.stores.saveBaselineState({
        ...state,
        nodeSeq: target.seq,
        ...input.route === undefined ? {} : { provider: input.route.provider, model: input.route.model },
        ...memories === undefined ? {} : { memoriesDigest: memories.digest },
      })
    }
    return false
  }
  const landedSeq = replaceSurfaceRange(
    input.session,
    target.seq,
    target.seq,
    composeBaselineContent(target, block),
    [target.seq],
    syntheticNodeId('mc-baseline'),
    magicContextSource(
      `Magic Context · baseline ${hard ? 'HARD rebuild' : 'soft refresh'} `
        + `(m[0] ${String(sets.baseline.length)} · m[1] ${String(sets.delta.length)} · ${String(memories?.lines.length ?? 0)} memories)`,
    ),
  )
  input.stores.saveBaselineState({
    ...state,
    nodeSeq: landedSeq,
    ...input.route === undefined ? {} : { provider: input.route.provider, model: input.route.model },
    ...memories === undefined ? {} : { memoriesDigest: memories.digest },
  })
  input.journal?.info(
    'baseline',
    `baseline ${hard ? 'HARD rebuild' : 'soft refresh'} (epoch ${String(state.epoch)})`,
    {
      mode: hard ? 'hard' : 'soft',
      epoch: state.epoch,
      nodeSeq: landedSeq,
      compartments: { baseline: sets.baseline.length, delta: sets.delta.length },
      memories: { rows: memories?.lines.length ?? 0, digest: memories?.digest.slice(0, 12) },
      profile: {
        rows: profile?.lines.length ?? 0,
        newRows: hard ? 0 : profile?.newLines.length ?? 0,
        digest: profile?.digest.slice(0, 12),
        watermark: state.profileWatermark,
      },
      memoryUpdates: {
        pending: updates?.updates.length ?? 0,
        rendered: hard ? 0 : updates?.updates.length ?? 0,
        cursor: state.maxMemoryMutationId,
        epochFingerprint: state.projectEpochFingerprint,
      },
      bytes: block.length,
      estTokens: estimateTokens(block),
      // Telemetry (2026-11-25): which block VERSION a landing carried. The
      // in-band frame is a static constant, so it changes no digest and cannot
      // force a HARD rebuild — a session keeps serving its old baseline until the
      // next execute-band pass happens to rewrite it. Without this flag "the fix
      // is not working" and "this session has not refreshed yet" look identical in
      // the journal, which is exactly the question a rollout has to answer:
      //   SELECT json_extract(data,'$.frame'), COUNT(*) FROM journal
      //    WHERE kind='baseline' GROUP BY 1;
      frame: block.includes(BASELINE_FRAME) ? 1 : 0,
      ...memoriesChanged ? { reason: 'memory-digest-changed' } : {},
      ...profileChanged ? { reason: 'profile-digest-changed' } : {},
      ...routeChanged ? { reason: 'route-changed' } : {},
      ...epochChanged ? { reason: 'project-memory-epoch-changed' } : {},
      ...cursorUpgrade ? { reason: 'mutation-cursor-upgrade' } : {},
      ...previous === undefined ? { reason: 'first-baseline' } : {},
    },
    input.sessionId,
  )
  return true
}

/** Upper bound of wire repairs per pass, so a pathological surface cannot monopolize the bust. */
const WIRE_REPAIR_CAP = 16

/**
 * The iron-rule repair: sweep live `tool/result` nodes whose tool_use left
 * the wire. One of them 400s every strict-provider request — the only adapter
 * failure mode that can take the whole conversation down — so they are
 * replaced with a tiny user note no matter what else this pass does. The
 * original content stays recoverable in the event log (the replacement cites
 * it); only the wire copy goes.
 * @returns the number of results swept this pass.
 */
function repairWirePairing(input: ManagementPassInput): number {
  const stranded = wireStrandedResults(input.session)
  if (stranded.length === 0) return 0
  const sweep = stranded.slice(0, WIRE_REPAIR_CAP)
  for (const defect of sweep) {
    replaceSurfaceRange(
      input.session,
      defect.seq,
      defect.seq,
      [{ type: 'text', text: '[magic-context] removed a tool result whose call left the wire' }],
      [defect.seq],
      syntheticNodeId(`mc-wire-repair-${String(defect.seq)}`),
      magicContextSource(`Magic Context · wire repair · removed stranded tool result ${String(defect.seq)}`),
    )
  }
  input.journal?.warn(
    'wire-repair',
    `swept ${String(sweep.length)} stranded tool result(s) off the wire`,
    {
      swept: sweep.length,
      seqs: sweep.map(defect => defect.seq),
      callIds: sweep.map(defect => defect.callId),
      remaining: stranded.length - sweep.length,
    },
    input.sessionId,
  )
  return sweep.length
}

/**
 * Run the management pass. Every step is independently guarded: a failure in
 * one must not wedge the turn (MC per-turn fail-open), and the next pass
 * re-decides from durable state.
 */
export function runManagementPass(input: ManagementPassInput): ManagementPassResult {
  const landedDrops: number[] = []
  let wireRepaired = 0
  const tokensBefore = surfaceTokens(input.session)
  const result: ManagementPassResult = {
    landedDrops,
    published: [],
    forceDropped: 0,
    wireRepaired: 0,
    baselineUpdated: false,
    historianStarted: false,
    tokensBefore,
    tokensAfter: tokensBefore,
    factsPromoted: 0,
    factsSeenAgain: 0,
  }

  // 1. Queued ctx_reduce marks.
  try {
    const toolNodes = enumerateSurfaceToolResults(input.session, callId =>
      input.stores.getTag(input.sessionId, { kind: 'tool-result', callId }))
    for (const tag of input.stores.listPendingDrops(input.sessionId)) {
      const node = toolNodes.find(candidate => candidate.tagNumber === tag)
      if (node === undefined) continue
      if (node.isPlaceholder) {
        input.stores.markDropLanded(input.sessionId, tag, node.seq)
        continue
      }
      const landedSeq = replaceToolResultContent(input.session, node.seq, dropPlaceholderContent(tag))
      input.stores.markDropLanded(input.sessionId, tag, landedSeq)
      landedDrops.push(tag)
    }
    if (landedDrops.length > 0) {
      const textBySeq = new Map(enumerateSurfaceNodes(input.session).map(node => [node.seq, node.text]))
      input.journal?.info(
        'drop-landed',
        `landed ${String(landedDrops.length)} drop(s): ${landedDrops.map(tag => `§${String(tag)}§`).join(', ')}`,
        {
          tags: landedDrops,
          count: landedDrops.length,
          estTokens: landedDrops.reduce((total, tag) => {
            const node = toolNodes.find(candidate => candidate.tagNumber === tag)
            const text = node === undefined ? undefined : textBySeq.get(node.seq)
            return total + (text === undefined ? 0 : estimateTokens(text))
          }, 0),
        },
        input.sessionId,
      )
    }

    // 1.5 Wire-pairing repair (the iron rule): sweep stranded results off the
    // wire before anything else reads the surface.
    wireRepaired = repairWirePairing(input)

    // 3. Force-band reclaim (before publishing, so a compartment range that
    //    lost its content to a drop still replaces the same nodes).
    let forceDropped = 0
    if (input.pressureStale === true && input.pressure !== undefined && input.pressure >= input.policy.forceThreshold) {
      // The reading says "over the force band" but it was recorded before the
      // surface changed: reclaiming again would drop against a prompt that no
      // longer exists (upstream MC v0.49.49's half of issue 828). Reclaim is
      // irreversible, so it waits for a reading that describes the current wire.
      input.journal?.info(
        'emergency-reclaim',
        `force band: skipped — the ${input.pressure.toFixed(1)}% reading predates a surface change; no reclaim against a stale measurement`,
        {
          dropped: 0,
          reason: 'stale-reading',
          tier: 'skipped-stale-reading',
          pressure: input.pressure,
        },
        input.sessionId,
      )
    } else if (input.pressure !== undefined && input.pressure >= input.policy.forceThreshold) {
      const generationBefore = input.session.surface.replaceGeneration
      // #731: pass the whole-surface estimate so the drop lane can refuse a
      // reclaim that cannot fit the request even at zero tool results.
      const reclaim = reclaimForEmergency(
        input.session, toolNodes, input.policy, input.contextWindow, surfaceTokens(input.session))
      forceDropped = reclaim.dropped.length
      if (forceDropped > 0) {
        input.journal?.warn(
          'emergency-reclaim',
          `force band: dropped ${String(forceDropped)} tool output(s) beyond the protected window`,
          {
            dropped: forceDropped,
            protected: reclaim.protectedCount,
            reason: 'force-threshold',
            pressure: input.pressure,
            generationBefore,
            generationAfter: input.session.surface.replaceGeneration,
          },
          input.sessionId,
        )
      } else if (reclaim.skipped === 'cannot-fit') {
        input.journal?.warn(
          'emergency-reclaim',
          `force band: reclaim skipped — dropping every reclaimable output still leaves ~${String(reclaim.residualTokens)} tokens against a ${String(input.contextWindow)}-token window (#731)`,
          {
            dropped: 0,
            protected: reclaim.protectedCount,
            reason: 'force-threshold',
            pressure: input.pressure,
            skipped: reclaim.skipped,
            residualTokens: reclaim.residualTokens,
            contextWindow: input.contextWindow,
            generationBefore,
            generationAfter: input.session.surface.replaceGeneration,
          },
          input.sessionId,
        )
      }
    }

    // 2 + 4: publish compartments, then refresh the baseline over the result.
    const nodes = enumerateSurfaceNodes(input.session)
    const { ids: published, factsPromoted, factsSeenAgain } = publishCompartments(input)
    const afterPublish = published.length === 0 ? nodes : enumerateSurfaceNodes(input.session)
    const baselineUpdated = refreshBaseline(input, afterPublish)

    // 5. Fire the historian out of band; it only writes a store row.
    let historianStarted = false
    if (input.historian !== undefined) {
      const deps: HistorianDeps = {
        stores: input.stores,
        policy: input.policy,
        llm: input.historian.llm,
        logger: input.logger,
        ...input.journal === undefined ? {} : { journal: input.journal },
        ...input.historian.route === undefined ? {} : { route: input.historian.route },
        ...input.historian.now === undefined ? {} : { now: input.historian.now },
        ...input.historian.cacheTelemetry === undefined ? {} : { cacheTelemetry: input.historian.cacheTelemetry },
        ...input.profileCollect === undefined ? {} : { profileCollect: input.profileCollect },
      }
      void runHistorian(deps, {
        sessionId: input.sessionId,
        session: input.session,
        nodes: enumerateSurfaceNodes(input.session),
        ...input.stores.baselineState(input.sessionId)?.nodeSeq === undefined
          ? {}
          : { baselineNodeSeq: input.stores.baselineState(input.sessionId)?.nodeSeq as SessionSeq },
        ...input.contextWindow === undefined ? {} : { contextWindow: input.contextWindow },
        ...input.route === undefined ? {} : { route: input.route },
      }).catch((error: unknown) => {
        const why = errText(error)
        input.logger.warn(
          `magic-context historian failed (continuing): ${why}`,
        )
        // runHistorian journals its own terminal events; this row fires only
        // if the promise itself rejects — a bug in the guard plumbing. Better
        // a phase-less error row than a silent failure.
        input.journal?.error('error', `historian promise rejected: ${why}`, {
          scope: 'historian-unhandled',
          detail: why,
          errorName: error instanceof Error ? error.name : typeof error,
        }, input.sessionId)
      })
      historianStarted = true
    }

    input.logger.info(
      `magic-context: execute pass (${input.pass.reason}) pressure=${input.pressure?.toFixed(1) ?? '?'}% `
        + `landed=[${landedDrops.map(tag => `§${String(tag)}§`).join(', ')}] `
        + `published=[${published.map(id => `§C${String(id)}§`).join(', ')}] `
        + `forceDropped=${String(forceDropped)} baseline=${baselineUpdated ? 'refreshed' : 'unchanged'} `
        + `tokens ${String(tokensBefore)}→${String(surfaceTokens(input.session))}`,
    )
    return {
      ...result,
      published,
      forceDropped,
      wireRepaired,
      baselineUpdated,
      historianStarted,
      tokensAfter: surfaceTokens(input.session),
      factsPromoted,
      factsSeenAgain,
    }
  } catch (error) {
    // A failed management pass must never wedge the turn: log and continue
    // with the tagged messages (MC per-turn fail-open). The journal row is
    // what makes the failure diagnosable — the logger line alone is why a
    // run of silent failures could survive unnoticed (test-design audit P1-3).
    const why = errText(error)
    input.logger.warn(
      `magic-context: management pass failed (continuing): ${why}`,
    )
    input.journal?.error('error', `management pass failed: ${why}`, {
      scope: 'management-pass',
      detail: why,
      errorName: error instanceof Error ? error.name : typeof error,
      pressure: input.pressure,
      trigger: input.pass.reason,
    }, input.sessionId)
    return result
  }
}
