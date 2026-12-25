import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_POLICY } from '../src/core/policy.ts'
import { PrefixCacheLedger } from '../src/core/prefix-cache.ts'
import { openStores } from '../src/core/stores.ts'
import { preStepListener, type PreStepDeps } from '../src/dsh/pre-step.ts'
import { ReduceNudgeTracker } from '../src/dsh/reduce-guidance.ts'

const roots: string[] = []
const ledgers: PrefixCacheLedger[] = []
afterEach(() => {
  for (const ledger of ledgers.splice(0)) { try { ledger.close() } catch { /* the test already closed it */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const row = (id: number, content: string, category = 'CONFIG_VALUES') => ({
  id, projectPath: 'git:shadow', category, content, importance: 80, shareable: false, permanent: false,
  updatedAt: 1000 + id, lastSeenAt: 1000 + id,
})
type RecallRow = ReturnType<typeof row>
function recallResult(rows: readonly RecallRow[], retiredIds: readonly number[] = []) {
  return {
    rows, lines: rows.map(item => `- ${item.content}`), digest: `digest-${rows.length}`,
    newRows: [], newLines: [],
    currentMaxMemoryId: rows.reduce((max, item) => Number.isSafeInteger(item.id) ? Math.max(max, item.id) : max, 0),
    eligibleIds: rows.map(item => item.id), eligibleRows: rows, retiredIds: [...retiredIds], identity: 'git:shadow',
  }
}

interface PlanRow {
  session_id: string
  epoch: number
  reason: string
  at: number
  data_json: string
}

/**
 * Run preStepListener against a minimal host stub. Management work after the
 * shadow observation may fail on these stubs; that is deliberate, because the
 * admitted decision must pass through intact regardless.
 */
function harness(options: {
  authority: RecallRow[]
  telemetry?: (ledger: PrefixCacheLedger) => PrefixCacheLedger
  overlayBudgetTokens?: number
}) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-shadow-wire-'))
  roots.push(dir)
  const dbPath = join(dir, 'dsh-magic-context.db')
  openStores(dir).close()
  const ledger = new PrefixCacheLedger(dbPath)
  ledgers.push(ledger)
  let authority = [...options.authority]
  let retiredIds: number[] = []
  const admitted = { kind: 'enter', messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] }] } as const
  const noop = () => undefined
  const warnings: string[] = []
  const prefixCache = { overlayBudgetTokens: options.overlayBudgetTokens ?? 512 }
  const deps = {
    ctx: { logger: { info: noop, warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')), error: noop } },
    config: { reduceGuidance: false, searchHint: false, memory: {}, prefixCache },
    stores: {
      latestUsage: () => ({ inputTokens: 340_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, recordedAt: 1 }),
      latestHistoryChangeAt: () => undefined,
      baselineState: () => undefined,
      getDomain: () => undefined,
      listDomainMembers: () => [],
      upsertDomain: noop,
      setDomainEnabled: noop,
      addDomainMember: noop,
      removeDomainMember: noop,
      getTag: () => undefined,
      listPendingDrops: () => [],
      listCompartments: () => [],
    },
    journal: undefined,
    llm: undefined,
    reduceTracker: new ReduceNudgeTracker(),
    lane: {
      visibleMemoryIdsBySession: new Map(),
      memoryRecall: {
        recall: () => recallResult(authority, retiredIds),
        profileRecall: () => undefined,
        mutations: () => undefined,
        maxMemoryId: () => authority.reduce((max, item) => Number.isSafeInteger(item.id) ? Math.max(max, item.id) : max, 0),
      },
    },
    projects: { seenIdentities: new Set(), sessionIdentity: new Map() },
    seenSessions: new Set(),
    activePolicy: () => ({ ...DEFAULT_POLICY, forceThreshold: 99 }),
    cacheTelemetry: options.telemetry === undefined ? ledger : options.telemetry(ledger),
  } as unknown as PreStepDeps
  const listener = preStepListener(deps)
  const payload = {
    messages: [], turn: 1, step: 1, signal: new AbortController().signal,
    agent: { session: { id: 'shadow-wire', header: {}, snapshotEvents: () => [], requestContext: () => ({ provider: 'mock', model: 'mock', contextWindow: 512_000 }), surface: { nodes: [], replaceGeneration: 0 } } },
  }
  return {
    dbPath, ledger, admitted, warnings,
    listen: () => listener(payload as never, async () => admitted),
    setAuthority: (rows: readonly RecallRow[], retired: readonly number[] = []) => { authority = [...rows]; retiredIds = [...retired] },
    setBudget: (tokens: number) => { prefixCache.overlayBudgetTokens = tokens },
    readPlans: (): PlanRow[] => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return db.prepare("SELECT session_id,epoch,reason,at,data_json FROM cache_transitions WHERE kind='shadow.projection' ORDER BY id").all() as unknown as PlanRow[]
      } finally { db.close() }
    },
  }
}

describe('pre-step shadow projection wiring', () => {
  it('records seed then append from real recall observations and never changes admitted messages', async () => {
    const h = harness({ authority: [row(1, 'first rule'), row(2, 'second rule')] })
    const first = await h.listen()
    expect(first).toEqual(h.admitted)
    expect(h.readPlans().length, h.warnings.join('\n')).toBe(1)
    expect(h.readPlans()[0]).toMatchObject({ session_id: 'shadow-wire', epoch: 1, reason: 'seed' })
    expect(JSON.parse(String(h.readPlans()[0]!.data_json))).toMatchObject({ shadowOnly: true, observed: 2, changes: 0 })

    h.setAuthority([row(1, 'first rule'), row(2, 'second rule'), row(3, 'third rule added live')])
    const second = await h.listen()
    expect(second).toEqual(h.admitted)
    const plans = h.readPlans()
    expect(plans).toHaveLength(2)
    expect(plans[1]).toMatchObject({ session_id: 'shadow-wire', epoch: 1, reason: 'append' })
    const data = JSON.parse(String(plans[1]!.data_json)) as Record<string, unknown>
    expect(data).toMatchObject({ shadowOnly: true, observed: 3, changes: 1, hardChanges: 0, budgetTokens: 512, withinBudget: true })
    expect(Number(data.estTokens)).toBeGreaterThan(0)
    expect(data.tailEstTokens).toBe(data.estTokens)
    expect(data.batchId).toMatch(/^shadow:[0-9a-f]{16}:1:[0-9a-f]{16}$/)
    // No actual projection/snapshot/overlay row is written by shadow planning.
    const db = new DatabaseSync(h.dbPath, { readOnly: true })
    try {
      for (const table of ['prefix_epochs', 'prefix_snapshots', 'memory_revisions', 'projection_heads', 'overlay_batches', 'policy_exposures', 'shadow_cost_samples']) {
        expect((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, table).toBe(0)
      }
    } finally { db.close() }
  })

  it('plans a budget rebase instead of appending past the budget, without leaking content or changing admitted messages', async () => {
    const h = harness({ authority: [row(1, 'first rule')], overlayBudgetTokens: 8 })
    expect(await h.listen()).toEqual(h.admitted)
    const privateContent = `over-budget-${'x'.repeat(4000)}`
    h.setAuthority([row(1, 'first rule'), row(2, privateContent)])
    expect(await h.listen()).toEqual(h.admitted)
    const plans = h.readPlans()
    expect(plans).toHaveLength(2)
    expect(plans[0]).toMatchObject({ epoch: 1, reason: 'seed' })
    // The full tail would cross the budget: a fresh epoch is planned with
    // hardChanges = 0 instead of appending an unbounded overlay.
    expect(plans[1]).toMatchObject({ epoch: 2, reason: 'rebase' })
    const data = JSON.parse(String(plans[1]!.data_json)) as Record<string, unknown>
    expect(data).toMatchObject({
      shadowOnly: true, observed: 2, changes: 1, hardChanges: 0, trigger: 'overlay-budget',
      ops: { assert: 1, correct: 0, restore: 0, retire: 0 }, budgetTokens: 8,
    })
    expect(Number(data.batchEstTokens)).toBeGreaterThan(8)
    expect(data.tailEstTokens).toBe(data.batchEstTokens)
    expect(data).not.toHaveProperty('withinBudget')
    expect(data).not.toHaveProperty('batchId')
    expect(data).not.toHaveProperty('sha256')
    // Overlay text is rendered transiently to measure it; telemetry stores no
    // memory text, batch bytes or hashes for a rejected/rebase tail.
    expect(plans[1]!.data_json).not.toContain('over-budget-')
    expect(plans[1]!.data_json).not.toContain('first rule')
    const db = new DatabaseSync(h.dbPath, { readOnly: true })
    try {
      for (const table of ['prefix_epochs', 'prefix_snapshots', 'memory_revisions', 'projection_heads', 'overlay_batches']) {
        expect((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, table).toBe(0)
      }
    } finally { db.close() }
  })

  it('plans a budget rebase once cumulative tail crosses the budget even when every batch fits on its own', async () => {
    const h = harness({ authority: [row(1, 'first rule')], overlayBudgetTokens: 100_000 })
    expect(await h.listen()).toEqual(h.admitted)
    h.setAuthority([row(1, 'first rule'), row(2, `first-big-${'a'.repeat(4000)}`)])
    expect(await h.listen()).toEqual(h.admitted)
    let plans = h.readPlans()
    expect(plans).toHaveLength(2)
    expect(plans[1]).toMatchObject({ epoch: 1, reason: 'append' })
    const first = JSON.parse(String(plans[1]!.data_json)) as Record<string, unknown>
    const firstTokens = Number(first.estTokens)
    expect(firstTokens).toBeGreaterThan(0)
    expect(first.withinBudget).toBe(true)
    const budget = Math.floor(firstTokens * 1.5)
    h.setBudget(budget)

    // Second batch alone is roughly the first one: it fits under the budget,
    // but the accumulated tail does not. Crossing plans the next epoch once.
    h.setAuthority([row(1, 'first rule'), row(2, `first-big-${'a'.repeat(4000)}`), row(3, `second-big-${'b'.repeat(4000)}`)])
    expect(await h.listen()).toEqual(h.admitted)
    plans = h.readPlans()
    expect(plans).toHaveLength(3)
    expect(plans[2]).toMatchObject({ epoch: 2, reason: 'rebase' })
    const rebase = JSON.parse(String(plans[2]!.data_json)) as Record<string, unknown>
    expect(rebase).toMatchObject({
      shadowOnly: true, observed: 3, changes: 1, hardChanges: 0, trigger: 'overlay-budget',
      ops: { assert: 1, correct: 0, restore: 0, retire: 0 }, budgetTokens: budget,
    })
    expect(Number(rebase.batchEstTokens)).toBeGreaterThan(0)
    expect(Number(rebase.batchEstTokens)).toBeLessThan(budget)
    expect(Number(rebase.tailEstTokens)).toBe(firstTokens + Number(rebase.batchEstTokens))
    expect(Number(rebase.tailEstTokens)).toBeGreaterThan(budget)
    expect(plans[2]!.data_json).not.toContain('first-big-')
    expect(plans[2]!.data_json).not.toContain('second-big-')
    // Nothing changed: the exceeded budget alone produces no duplicate plan.
    expect(await h.listen()).toEqual(h.admitted)
    expect(h.readPlans()).toHaveLength(3)

    // Next change opens epoch 2 with a reset tail that fits the same budget.
    h.setAuthority([
      row(1, 'first rule'), row(2, `first-big-${'a'.repeat(4000)}`), row(3, `second-big-${'b'.repeat(4000)}`),
      row(4, 'small tail update'),
    ])
    expect(await h.listen()).toEqual(h.admitted)
    plans = h.readPlans()
    expect(plans).toHaveLength(4)
    expect(plans[3]).toMatchObject({ epoch: 2, reason: 'append' })
    const next = JSON.parse(String(plans[3]!.data_json)) as Record<string, unknown>
    expect(next).toMatchObject({ shadowOnly: true, observed: 4, changes: 1, hardChanges: 0, withinBudget: true, budgetTokens: budget })
    expect(next.tailEstTokens).toBe(next.estTokens)
    expect(Number(next.tailEstTokens)).toBeLessThanOrEqual(budget)
  })

  it('records soft retirement and restore as epoch-1 appends, then rebases once when an active row disappears from authority', async () => {
    const base = [row(1, 'first rule'), row(2, 'second rule')]
    const h = harness({ authority: base })
    expect(await h.listen()).toEqual(h.admitted)
    // Soft retirement: row 2 is still in eligibleRows but decay scoring retires it.
    h.setAuthority(base, [2])
    expect(await h.listen()).toEqual(h.admitted)
    let plans = h.readPlans()
    expect(plans).toHaveLength(2)
    expect(plans[1]).toMatchObject({ epoch: 1, reason: 'append' })
    expect(JSON.parse(String(plans[1]!.data_json))).toMatchObject({
      shadowOnly: true, observed: 2, changes: 1, hardChanges: 0,
      ops: { assert: 0, correct: 0, restore: 0, retire: 1 }, withinBudget: true,
    })
    const retired = JSON.parse(String(plans[1]!.data_json)) as Record<string, unknown>
    expect(retired.tailEstTokens).toBe(retired.estTokens)
    // Reappearing unchanged: restore is an ordinary appended tail in epoch 1.
    h.setAuthority(base)
    expect(await h.listen()).toEqual(h.admitted)
    plans = h.readPlans()
    expect(plans).toHaveLength(3)
    expect(plans[2]).toMatchObject({ epoch: 1, reason: 'append' })
    expect(JSON.parse(String(plans[2]!.data_json))).toMatchObject({
      changes: 1, hardChanges: 0, ops: { assert: 0, correct: 0, restore: 1, retire: 0 }, withinBudget: true,
    })
    const restored = JSON.parse(String(plans[2]!.data_json)) as Record<string, unknown>
    expect(Number(restored.tailEstTokens)).toBe(Number(retired.tailEstTokens) + Number(restored.estTokens))
    // Missing from the authority view: a hard retirement forces epoch 2. A
    // rebase plan carries counts only, never overlay size or hashes.
    h.setAuthority([base[0]!])
    expect(await h.listen()).toEqual(h.admitted)
    plans = h.readPlans()
    expect(plans).toHaveLength(4)
    expect(plans[3]).toMatchObject({ epoch: 2, reason: 'rebase' })
    const rebase = JSON.parse(String(plans[3]!.data_json)) as Record<string, unknown>
    expect(rebase).toMatchObject({
      shadowOnly: true, observed: 1, changes: 1, hardChanges: 1, trigger: 'hard-invalidation',
      ops: { assert: 0, correct: 0, restore: 0, retire: 1 },
      tailEstTokens: restored.tailEstTokens,
    })
    expect(rebase).not.toHaveProperty('withinBudget')
    expect(rebase).not.toHaveProperty('estTokens')
    expect(rebase).not.toHaveProperty('batchEstTokens')
    expect(rebase).not.toHaveProperty('budgetTokens')
    // Identical authority again: nothing changed, so no duplicate plan.
    expect(await h.listen()).toEqual(h.admitted)
    expect(h.readPlans()).toHaveLength(4)
    // A later change in epoch 2 starts from a zero tail (the hard rebase reset it).
    h.setAuthority([base[0]!, row(5, 'new rule after hard rebase')])
    expect(await h.listen()).toEqual(h.admitted)
    plans = h.readPlans()
    expect(plans).toHaveLength(5)
    expect(plans[4]).toMatchObject({ epoch: 2, reason: 'append' })
    const afterHard = JSON.parse(String(plans[4]!.data_json)) as Record<string, unknown>
    expect(afterHard.tailEstTokens).toBe(afterHard.estTokens)
  })

  it('contains a malformed authority row without disturbing the turn, then seeds from the next valid observation', async () => {
    const h = harness({ authority: [{ ...row(1, 'valid rule'), id: 0 }] })
    expect(await h.listen()).toEqual(h.admitted)
    expect(h.readPlans()).toHaveLength(0)
    // The failed observation must not leave a half-seeded view behind.
    h.setAuthority([row(1, 'valid rule')])
    expect(await h.listen()).toEqual(h.admitted)
    const plans = h.readPlans()
    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatchObject({ epoch: 1, reason: 'seed' })
    expect(JSON.parse(String(plans[0]!.data_json))).toMatchObject({ shadowOnly: true, observed: 1, changes: 0 })
  })

  it('keeps admitted messages when shadow telemetry throws and continues planning after the sink recovers', async () => {
    let failShadowTransition = true
    const h = harness({
      authority: [row(1, 'first rule')],
      telemetry: ledger => new Proxy(ledger, {
        get(target, property) {
          if (property === 'transition') {
            return (input: { kind?: string }) => {
              if (failShadowTransition && input?.kind === 'shadow.projection') throw new Error('simulated shadow telemetry failure')
              return target.transition(input)
            }
          }
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }),
    })
    expect(await h.listen()).toEqual(h.admitted)
    expect(h.readPlans()).toHaveLength(0)
    failShadowTransition = false
    h.setAuthority([row(1, 'first rule'), row(2, 'second rule')])
    expect(await h.listen()).toEqual(h.admitted)
    const plans = h.readPlans()
    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatchObject({ epoch: 1, reason: 'append' })
    expect(JSON.parse(String(plans[0]!.data_json))).toMatchObject({
      shadowOnly: true, observed: 2, changes: 1, hardChanges: 0, budgetTokens: 512, withinBudget: true,
    })
  })
})
