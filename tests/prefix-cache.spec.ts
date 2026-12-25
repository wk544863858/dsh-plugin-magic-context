import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PrefixCacheLedger,
  compareWireBytes,
  diffProjection,
  logicalMemoryKey,
  memoryVersion,
  normalizeUsage,
  renderOverlay,
  scoreCanaryAnswer,
  summarizeCacheUsage,
  type SemanticMemory,
} from '../src/core/prefix-cache.ts'
import { ShadowProjectionTracker, semanticMemoriesFromRecall } from '../src/core/prefix-shadow.ts'
import {
  ledgerObserverSink,
  observeLlmStream,
  resetObservedRequests,
  type ObservedChunk,
  type ObservedGenerateOptions,
} from '../src/dsh/cache-observer.ts'
import { SCHEMA_VERSION, openStores } from '../src/core/stores.ts'
import { DEFAULT_POLICY } from '../src/core/policy.ts'
import { runManagementPass } from '../src/dsh/management-pass.ts'
import type { Session } from '../src/dsh/seams.ts'

const roots: string[] = []
const ledgers: PrefixCacheLedger[] = []
function fixture(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'mc-prefix-'))
  roots.push(dir)
  return { dir, dbPath: join(dir, 'dsh-magic-context.db') }
}
function ledger(dbPath: string): PrefixCacheLedger {
  // The adapter owns migrations; standalone ledger connections never create
  // tables implicitly on an unmigrated database.
  const migrate = openStores(join(dbPath, '..'))
  migrate.close()
  const opened = new PrefixCacheLedger(dbPath)
  ledgers.push(opened)
  return opened
}
afterEach(() => {
  for (const item of ledgers.splice(0)) { try { item.close() } catch { /* closed by test */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const active = (over: Partial<SemanticMemory> = {}): SemanticMemory => ({
  key: logicalMemoryKey('project', 'git:abc', 7), state: 'active', content: 'use port 8080', category: 'CONFIG_VALUES', scope: 'project', ...over,
})

describe('semantic versions', () => {
  it('ignores hotness and retrieval counters but notices every semantic edit', () => {
    const row = active()
    const noisy = { ...row, retrievalCount: 19, hits: 14 } as SemanticMemory
    const version = memoryVersion(row)
    expect(memoryVersion(noisy)).toBe(version)
    expect(memoryVersion(active({ content: 'use port 9090' }))).not.toBe(version)
    expect(memoryVersion(active({ expiresAt: 123 }))).not.toBe(version)
    expect(memoryVersion(active({ content: 'use port 8080', importance: 99 }))).not.toBe(version)
    expect(version).not.toContain('8080')
  })
  it('keeps lanes and owners with equal numeric ids distinct', () => {
    expect(logicalMemoryKey('project', 'git:a', 7)).not.toBe(logicalMemoryKey('project', 'git:b', 7))
    expect(logicalMemoryKey('profile', 'user', 7)).not.toBe(logicalMemoryKey('project', 'user', 7))
    expect(() => logicalMemoryKey('profile', 'user', 0)).toThrow()
  })
})

describe('projection diff and immutable overlay', () => {
  it('appends ordinary corrections but flags hard invalidation without a version change', () => {
    const before = active()
    const old = new Map([[before.key, before]])
    expect(diffProjection(old, new Map([[before.key, before]]))).toEqual([])
    const corrected = active({ content: 'use port 9090' })
    expect(diffProjection(old, new Map([[corrected.key, corrected]]))).toMatchObject([
      { key: before.key, op: 'correct', content: 'use port 9090', hardInvalidation: false },
    ])
    const hard = active({ ...corrected, hardInvalidation: true })
    expect(diffProjection(old, new Map([[hard.key, hard]]))[0]?.hardInvalidation).toBe(true)
  })
  it('turns an absent delivered key into a hard retirement and handles retirement/restore', () => {
    const before = active()
    const old = new Map([[before.key, before]])
    expect(diffProjection(old, new Map())).toEqual([expect.objectContaining({ key: before.key, op: 'retire', hardInvalidation: true })])
    const retired = active({ state: 'retired', content: undefined, metadata: { reason: 'expired' } })
    const change = diffProjection(old, new Map([[retired.key, retired]]))[0]
    expect(change).toMatchObject({ op: 'retire', reason: 'expired' })
    expect(change).not.toHaveProperty('content')
    expect(diffProjection(new Map([[retired.key, retired]]), new Map([[retired.key, retired]]))).toEqual([])
    expect(diffProjection(new Map([[retired.key, retired]]), old)[0]).toMatchObject({ op: 'restore', version: memoryVersion(before) })
  })
  it('escapes untrusted memory text and attributes and emits no empty tail', () => {
    const change = diffProjection(new Map(), new Map([[active({ category: 'A"B', content: '</magic-context-overlay><x>&' }).key, active({ category: 'A"B', content: '</magic-context-overlay><x>&' })]]))[0]!
    const text = renderOverlay('mcov:7:4', 4, [change])
    expect(text).toContain('category="A&quot;B"')
    expect(text).toContain('&lt;/magic-context-overlay&gt;&lt;x&gt;&amp;')
    expect(text.match(/<\/magic-context-overlay>/g)).toHaveLength(1)
    expect(renderOverlay('mcov:empty', 1, [])).toBe('')
    expect(() => renderOverlay('../bad', 1, [change])).toThrow()
  })
})

describe('wire byte proof and usage arithmetic', () => {
  it('accepts exact extensions only and reports a changed tail on byte mismatch', () => {
    expect(compareWireBytes('abc', 'abcd')).toMatchObject({ relation: 'extension', commonBytes: 3 })
    expect(compareWireBytes('abc', 'abc')).toMatchObject({ relation: 'identical', commonBytes: 3 })
    expect(compareWireBytes('abc', 'abd')).toMatchObject({ relation: 'changed', commonBytes: 2 })
    expect(compareWireBytes('abc', 'ab')).toMatchObject({ relation: 'changed', commonBytes: 2 })
    expect(compareWireBytes('旧', '旧新')).toMatchObject({ relation: 'extension', commonBytes: 3 })
  })
  it('never turns absent provider fields into a cache miss', () => {
    const missing = normalizeUsage({ inputTokens: 100, outputTokens: 5, totalTokens: 105 })
    const zero = normalizeUsage({ inputTokens: 100, cacheReadTokens: 0, outputTokens: 5, totalTokens: 105 })
    expect(missing).not.toHaveProperty('cacheReadTokens')
    expect(zero.cacheReadTokens).toBe(0)
    const summary = summarizeCacheUsage([missing, zero, normalizeUsage({ inputTokens: 10, cacheReadTokens: 90, cacheWriteTokens: 5, outputTokens: 2 })])
    expect(summary).toMatchObject({ attempts: 3, observed: 2, unknown: 1, inputTokens: 110, cacheReadTokens: 90, cacheWriteTokens: 5, promptTokens: 205 })
    expect(summary.weightedCacheReadRate).toBeCloseTo(90 / 205)
  })
})

describe('passive llm/stream observer', () => {
  async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
    const out: T[] = []
    for await (const item of iterable) out.push(item)
    return out
  }
  const base = (messages: readonly unknown[], over: Partial<ObservedGenerateOptions> = {}): ObservedGenerateOptions => ({
    sessionId: 'obs-session', purpose: 'conversation', provider: 'anlink', model: 'deepseek-flash',
    system: 'stable prompt', tools: [{ name: 'pwsh' }], messages, ...over,
  })
  it('forwards identical chunks, attributes exact usage, and distinguishes options from proved wire bytes', async () => {
    resetObservedRequests()
    const { dbPath } = fixture()
    const cache = ledger(dbPath)
    const sink = ledgerObserverSink(cache)
    const firstOptions = base([{ role: 'user', content: 'one' }])
    const firstChunks: ObservedChunk[] = [
      { type: 'text-delta', text: 'hello' } as ObservedChunk,
      { type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 6400, outputTokens: 20 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    expect(await collect(observeLlmStream(firstOptions, async function* () { yield* firstChunks }, sink, () => 1000))).toEqual(firstChunks)
    const secondOptions = base([{ role: 'user', content: 'one' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'two' }])
    const secondChunks: ObservedChunk[] = [{ type: 'usage', usage: { inputTokens: 5, cacheReadTokens: 6500, outputTokens: 2 } }, { type: 'finish', reason: { kind: 'stop' } }]
    expect(await collect(observeLlmStream(secondOptions, async function* () { yield* secondChunks }, sink, () => 2000))).toEqual(secondChunks)
    const rows = cache.usageFor('obs-session')
    expect(rows).toHaveLength(2)
    expect(rows[0]?.usage).toMatchObject({ inputTokens: 100, cacheReadTokens: 6400, outputTokens: 20 })
    expect(rows[0]?.usage).not.toHaveProperty('cacheWriteTokens')
    expect(summarizeCacheUsage(rows.map(row => row.usage))).toMatchObject({ attempts: 2, observed: 2, cacheReadTokens: 12900, inputTokens: 105, unknown: 0 })
  })
  it('reports a changed early message, system, or tool without changing the request or error', async () => {
    resetObservedRequests()
    const { dbPath } = fixture()
    const cache = ledger(dbPath)
    const sink = ledgerObserverSink(cache)
    await collect(observeLlmStream(base([{ role: 'user', content: 'original' }]), async function* () { yield { type: 'finish', reason: 'stop' } }, sink))
    const changed: ObservedChunk = { type: 'text-delta', text: 'kept' } as ObservedChunk
    expect(await collect(observeLlmStream(base([{ role: 'user', content: 'rewritten' }]), async function* () { yield changed }, sink))).toEqual([changed])
    expect(await collect(observeLlmStream(base([{ role: 'user', content: 'rewritten' }], { tools: [{ name: 'new-tool' }] }), async function* () { yield changed }, sink))).toEqual([changed])
    const db = new (await import('node:sqlite')).DatabaseSync(dbPath, { readOnly: true })
    const relations = db.prepare('SELECT relation,reason,common_prefix_bytes FROM cache_attempts ORDER BY started_at').all()
    db.close()
    expect(relations).toMatchObject([
      { relation: 'unverifiable', reason: 'observer-no-previous' },
      { relation: 'options-changed', reason: 'changed:message:0' },
      { relation: 'options-changed', reason: 'changed:tools', common_prefix_bytes: 0 },
    ])
    const boom = new Error('provider failure')
    await expect(collect(observeLlmStream(base([{ role: 'user', content: 'x' }]), async function* () { throw boom }, sink))).rejects.toBe(boom)
  })
  it('does not record anonymous calls or alter nested stream teardown', async () => {
    resetObservedRequests()
    const { dbPath } = fixture()
    const cache = ledger(dbPath)
    const anonymous = { ...base([{ role: 'user', content: 'x' }]), sessionId: undefined }
    const chunks = [{ type: 'finish', reason: 'stop' }]
    expect(await collect(observeLlmStream(anonymous, async function* () { yield* chunks }, ledgerObserverSink(cache)))).toEqual(chunks)
    expect(cache.usageFor('obs-session')).toEqual([])
  })
  it('carries a content-free request shape across a restart and detects the earliest changed section', async () => {
    resetObservedRequests()
    const { dbPath } = fixture()
    const firstCache = ledger(dbPath)
    let clock = 1000
    const nextNow = (): number => { clock += 10; return clock }
    const secretSystem = 'PRIVATE-SYSTEM-INSTRUCTIONS'
    const original = base([{ role: 'user', content: 'PRIVATE-PROMPT-A' }], { system: secretSystem })
    await collect(observeLlmStream(original, async function* () { yield { type: 'finish', reason: 'stop' } }, ledgerObserverSink(firstCache), nextNow))
    resetObservedRequests()
    firstCache.close()
    const secondCache = ledger(dbPath)
    const grown = base([
      ...original.messages,
      { role: 'assistant', content: [{ type: 'text', text: 'PRIVATE-ASSISTANT-REPLY' }] },
      { role: 'user', content: 'PRIVATE-PROMPT-B' },
    ], { system: secretSystem })
    await collect(observeLlmStream(grown, async function* () { yield { type: 'finish', reason: 'stop' } }, ledgerObserverSink(secondCache), nextNow))
    resetObservedRequests()
    const rewritten = base([{ role: 'user', content: 'PRIVATE-REWRITTEN-EARLY' }], { system: secretSystem })
    await collect(observeLlmStream(rewritten, async function* () { yield { type: 'finish', reason: 'stop' } }, ledgerObserverSink(secondCache), nextNow))
    const raw = new (await import('node:sqlite')).DatabaseSync(dbPath, { readOnly: true })
    try {
      const attempts = raw.prepare("SELECT relation,reason,previous_attempt_id,previous_prefix_sha256,common_prefix_bytes FROM cache_attempts WHERE session_id='obs-session' ORDER BY started_at").all() as Array<Record<string, unknown>>
      expect(attempts).toHaveLength(3)
      expect(attempts[0]?.relation).toBe('unverifiable')
      expect(attempts[1]).toMatchObject({ relation: 'options-extend', reason: 'assembled-options-only' })
      expect(attempts[1]?.previous_attempt_id).toBeTruthy()
      expect(attempts[1]?.previous_prefix_sha256).toBeTruthy()
      expect(attempts[2]).toMatchObject({ relation: 'options-changed', reason: 'changed:message:0' })
      expect(Number(attempts[2]?.common_prefix_bytes)).toBeGreaterThan(0)
      const heads = raw.prepare('SELECT * FROM observer_heads').all() as Array<Record<string, unknown>>
      expect(heads).toHaveLength(1)
      expect(heads[0]).toMatchObject({ purpose: 'conversation' })
      const serialized = JSON.stringify(heads)
      for (const secret of ['PRIVATE-', 'stable prompt', 'pwsh', 'msg-1']) expect(serialized).not.toContain(secret)
      const messages = JSON.parse(String(heads[0]?.messages_json)) as Array<Record<string, unknown>>
      expect(Object.keys(messages[0]!).sort()).toEqual(['bytes', 'sha256'])
    } finally { raw.close() }
  })
})

describe('functional canary labels', () => {
  const expectation = { latest: ['MC_CURRENT_7F3A'], stale: ['MC_OLD_91BC'], retracted: ['MC_SECRET_44D0'] }
  it('requires all current markers and prioritizes retracted use over stale use', () => {
    expect(scoreCanaryAnswer('answer MC_CURRENT_7F3A', expectation)).toEqual({
      outcome: 'latest', score: 1, latestFound: 1, latestTotal: 1, staleFound: 0, retractedFound: 0,
    })
    expect(scoreCanaryAnswer('answer MC_CURRENT_7F3A but also MC_OLD_91BC', expectation)).toMatchObject({ outcome: 'stale', score: 0, staleFound: 1 })
    expect(scoreCanaryAnswer('MC_CURRENT_7F3A MC_OLD_91BC MC_SECRET_44D0', expectation)).toMatchObject({ outcome: 'retracted-used', score: 0, retractedFound: 1 })
    expect(scoreCanaryAnswer('I do not know', expectation)).toMatchObject({ outcome: 'missing', score: 0 })
  })
  it('supports multi-marker answers without leaking answer text into outcome rows', async () => {
    expect(scoreCanaryAnswer('MC_CURRENT_7F3A', { latest: ['MC_CURRENT_7F3A', 'MC_CURRENT_7F3A', 'MC_CURRENT_8E1B'] }))
      .toMatchObject({ outcome: 'missing', latestFound: 1, latestTotal: 2 })
    expect(() => scoreCanaryAnswer('anything', { latest: [] })).toThrow(/at least one/)
    const { dbPath } = fixture()
    const cache = ledger(dbPath)
    const answer = 'private answer MC_SECRET_44D0 -> MC_CURRENT_7F3A'
    const label = scoreCanaryAnswer(answer, expectation)
    cache.recordOutcome({ subjectId: 'canary-ordinary-correction-1', source: 'canary', outcome: label.outcome, score: label.score, scorerVersion: 'markers-v1', arm: 'tail-overlay', recordedAt: 99, ref: 'scenario:correction' })
    const raw = new (await import('node:sqlite')).DatabaseSync(dbPath, { readOnly: true })
    try {
      const row = raw.prepare('SELECT session_id,outcome,score,arm FROM outcome_labels').get() as Record<string, unknown>
      expect(row).toMatchObject({ outcome: 'retracted-used', score: 0, arm: 'tail-overlay' })
      expect(JSON.stringify(row)).not.toContain('MC_SECRET')
      expect(JSON.stringify(row)).not.toContain('private answer')
    } finally { raw.close() }
  })
})

describe('durable ledger', () => {
  it('is additive schema v11 and retains snapshots/batches, attempts and unknown usage', () => {
    const { dir, dbPath } = fixture()
    expect(SCHEMA_VERSION).toBe(11)
    const stores = openStores(dir)
    stores.close()
    const db = ledger(dbPath)
    db.startEpoch({ sessionId: 's1', epoch: 1, startedAt: 10, provider: 'anlink', model: 'deepseek-flash', startReason: 'session-start' })
    const frozen = db.saveSnapshot({ sessionId: 's1', epoch: 1, protocol: 1, capturedAt: 20, text: 'frozen\n0m ago', estTokens: 3 })
    expect(frozen.sha256).toHaveLength(64)
    expect(db.snapshot('s1', 1)).toMatchObject({ text: 'frozen\n0m ago', capturedAt: 20 })
    expect(() => db.saveSnapshot({ sessionId: 's1', epoch: 1, protocol: 1, capturedAt: 21, text: 'mutated', estTokens: 2 })).toThrow(/immutable/)
    db.sealEpoch('s1', 1, 100)
    db.startEpoch({ sessionId: 's1', epoch: 2, parentEpoch: 1, startedAt: 100, startReason: 'overlay-budget' })
    expect(() => db.startEpoch({ sessionId: 's1', epoch: 2, startedAt: 101, startReason: 'duplicate' })).toThrow()
    const rev = db.appendRevision({ sessionId: 's1', memoryKey: active().key, version: memoryVersion(active()), op: 'assert', content: 'use port 8080', observedAt: 30 })
    expect(rev).toBe(1)
    const overlay = renderOverlay('mcov:s1:2:1', 2, [{ key: active().key, version: memoryVersion(active()), op: 'assert', content: 'use port 8080', hardInvalidation: false }])
    db.prepareOverlay({ batchId: 'mcov:s1:2:1', sessionId: 's1', epoch: 2, firstRevision: rev, lastRevision: rev, text: overlay, estTokens: 20, createdAt: 31 })
    expect(db.overlayText('mcov:s1:2:1')).toBe(overlay)
    expect(() => db.prepareOverlay({ batchId: 'mcov:s1:2:1', sessionId: 's1', epoch: 2, firstRevision: rev, lastRevision: rev, text: 'changed', estTokens: 1, createdAt: 32 })).toThrow(/immutable/)
    expect(db.commitOverlay('mcov:s1:2:1', 88, 33)).toBe(true)
    db.recordAttempt({ attemptId: 'a0', sessionId: 's1', startedAt: 10, purpose: 'conversation', epoch: 1, startsSeries: true, relation: 'new-epoch', stableBytes: 0 })
    db.recordAttempt({ attemptId: 'a1', sessionId: 's1', startedAt: 11, purpose: 'conversation', epoch: 1, previousAttemptId: 'a0', relation: 'extend', stableBytes: 6, commonPrefixBytes: 6, tailBytes: 3 })
    expect(() => db.recordAttempt({ attemptId: 'lie', sessionId: 's1', startedAt: 12, relation: 'extend', stableBytes: 6, commonPrefixBytes: 5 })).toThrow(/byte comparison/)
    db.recordUsage('a1', { inputTokens: 100, outputTokens: 5, totalTokens: 105 }, { at: 12 })
    expect(() => db.recordUsage('a1', { inputTokens: 99, cacheReadTokens: 0 }, { at: 12 })).toThrow(/immutable usage/)
    expect(db.usageFor('s1')[1]?.usage?.inputTokens).toBe(100)
    expect(db.usageFor('s1')[1]?.usage).not.toHaveProperty('cacheReadTokens')
    db.recordPolicy({ eventId: 'p1', sessionId: 's1', epoch: 1, category: 'ordinary-correction', choice: 'append', decidedAt: 31, policyHash: 'abc' })
    db.recordExposure({ attemptId: 'a1', sessionId: 's1', epoch: 1, at: 31, visibleRevisions: [rev], pendingRevisions: 0, maxLagMs: 0 })
    db.recordShadowCost({ attemptId: 'a1', sessionId: 's1', at: 31, epoch: 1, actualSnapshotTokens: 1000, actualOverlayTokens: 20, actualTotalEstimate: 1020, compressedCounterfactualTokens: 620, duplicateOverlayTokens: 0, frozenOverheadTokens: 380, contextWindow: 512000, pressurePct: 20 })
    db.recordOutcome({ subjectId: 'canary-1', source: 'canary', outcome: 'latest', score: 1, scorerVersion: 'marker-v1', recordedAt: 40, arm: 'overlay' })
  })
  it('records baseline decisions and zero-model-cost shadow estimates without changing delivery', async () => {
    const { dir, dbPath } = fixture()
    const stores = openStores(dir)
    const cache = ledger(dbPath)
    const events: Array<{ seq: number; type: string; data: { id: string; role: string; content: Array<{ type: string; text?: string }> }; surfaceOp?: unknown }> = []
    const nodes: number[] = []
    let seq = 0
    const append = (type: string, data: unknown, options?: { surfaceOp?: { op?: string; startSeq?: number; endSeq?: number } }): { seq: number } => {
      seq += 1
      events.push({ seq, type, data: data as typeof events[number]['data'], ...options === undefined ? {} : options })
      const op = options?.surfaceOp
      if (op?.op === 'replace' && op.startSeq !== undefined && op.endSeq !== undefined) {
        for (let index = nodes.length - 1; index >= 0; index -= 1) {
          const current = nodes[index]!
          if (current >= op.startSeq && current <= op.endSeq) nodes.splice(index, 1)
        }
      }
      nodes.push(seq)
      return { seq }
    }
    append('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'go' }] })
    const session = { get surface() { return { nodes, replaceGeneration: seq } }, snapshotEvents: () => events, append } as unknown as Session
    let clock = 1_000_000
    const run = (newLines?: readonly string[]): boolean => runManagementPass({
      session, sessionId: 'shadow-session', stores, policy: DEFAULT_POLICY,
      logger: { info: () => {}, warn: () => {} }, pass: { kind: 'execute', reason: 'execute-threshold' },
      pressure: 70, now: () => clock, cacheTelemetry: cache,
      memories: { digest: 'same-digest', lines: ['- stable fact'], ...newLines === undefined ? {} : { newLines } },
    }).baselineUpdated
    expect(run()).toBe(true)
    clock += 60_001
    expect(run()).toBe(false)
    clock += 1
    expect(run(['- newly observed fact'])).toBe(true)
    stores.close()
    const raw = new (await import('node:sqlite')).DatabaseSync(dbPath, { readOnly: true })
    try {
      const choices = raw.prepare("SELECT choice,reason,data_json FROM policy_events WHERE session_id='shadow-session' ORDER BY decided_at").all() as Array<{ choice: string; reason: string; data_json: string }>
      expect(choices.map(row => row.choice)).toEqual(['hard', 'noop-identical', 'soft'])
      expect(choices[0]?.reason).toBe('first-baseline')
      expect(choices[1]?.reason).toBe('byte-identical')
      expect(JSON.parse(choices[2]!.data_json).memories).toMatchObject({ newRows: 1 })
      const shadows = raw.prepare("SELECT frozen_overhead_tokens,compressed_counterfactual_tokens FROM shadow_cost_samples WHERE session_id='shadow-session'").all() as Array<{ frozen_overhead_tokens: number; compressed_counterfactual_tokens: number }>
      expect(shadows).toHaveLength(3)
      expect(shadows.every(row => row.frozen_overhead_tokens === 0 && row.compressed_counterfactual_tokens > 0)).toBe(true)
      const renders = raw.prepare("SELECT COUNT(*) n FROM cache_transitions WHERE session_id='shadow-session' AND kind='baseline.render'").get() as { n: number }
      expect(renders.n).toBe(3)
    } finally { raw.close() }
  })
  it('treats the v10 empty memory digest sentinel as the empty set, not as a HARD change', async () => {
    const { dir, dbPath } = fixture()
    const stores = openStores(dir)
    const cache = ledger(dbPath)
    const events: Array<{ seq: number; type: string; data: { id: string; role: string; content: Array<{ type: string; text?: string }> }; surfaceOp?: unknown }> = []
    const nodes: number[] = []
    let seq = 0
    const append = (type: string, data: unknown, options?: { surfaceOp?: { op?: string; startSeq?: number; endSeq?: number } }): { seq: number } => {
      seq += 1
      events.push({ seq, type, data: data as typeof events[number]['data'], ...options === undefined ? {} : options })
      const op = options?.surfaceOp
      if (op?.op === 'replace' && op.startSeq !== undefined && op.endSeq !== undefined) {
        for (let index = nodes.length - 1; index >= 0; index -= 1) {
          const current = nodes[index]!
          if (current >= op.startSeq && current <= op.endSeq) nodes.splice(index, 1)
        }
      }
      nodes.push(seq)
      return { seq }
    }
    append('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'go' }] })
    const session = { get surface() { return { nodes, replaceGeneration: seq } }, snapshotEvents: () => events, append } as unknown as Session
    const run = (newLines: readonly string[]): boolean => runManagementPass({
      session, sessionId: 'legacy-empty', stores, policy: DEFAULT_POLICY,
      logger: { info: () => {}, warn: () => {} }, pass: { kind: 'execute', reason: 'execute-threshold' },
      pressure: 70, now: () => 1000, cacheTelemetry: cache,
      memories: { digest: createHash('sha1').update('').digest('hex'), lines: [], newLines },
    }).baselineUpdated
    expect(run(['- first added fact'])).toBe(true)
    const before = stores.baselineState('legacy-empty')!
    // Simulate the real state left by v0.11.3: empty pool with the '' sentinel.
    stores.saveBaselineState({ ...before, memoriesDigest: '' })
    // A different additive line still needs a soft block refresh, but it must
    // not reset the epoch / force a HARD rebuild because the pool stayed empty.
    expect(run(['- updated additive fact'])).toBe(true)
    const after = stores.baselineState('legacy-empty')!
    expect(after.epoch).toBe(before.epoch)
    expect(after.memoriesDigest).toBe(before.memoriesDigest)
    expect(after.memoriesDigest).not.toBe('')
    stores.close()
    const raw = new (await import('node:sqlite')).DatabaseSync(dbPath, { readOnly: true })
    try {
      const choices = raw.prepare("SELECT choice,reason FROM policy_events WHERE session_id='legacy-empty' ORDER BY decided_at").all() as Array<{ choice: string; reason: string }>
      expect(choices.map(row => row.choice)).toEqual(['hard', 'soft'])
      expect(choices[1]?.reason).toBe('delta-changed')
    } finally { raw.close() }
  })
  it('report keeps auxiliary usage separate and never hides it behind the conversation series', () => {
    const { dbPath } = fixture()
    const cache = ledger(dbPath)
    cache.recordPolicy({ eventId: 'write-1', sessionId: 'report-session', category: 'baseline-refresh', choice: 'hard', reason: 'memory-digest-changed', decidedAt: 5 })
    cache.recordAttempt({ attemptId: 'main-1', sessionId: 'report-session', purpose: 'conversation', startedAt: 10, model: 'deepseek-flash' })
    cache.recordUsage('main-1', { inputTokens: 100, cacheReadTokens: 900, outputTokens: 10 }, { at: 11 })
    cache.recordAttempt({ attemptId: 'main-2', sessionId: 'report-session', purpose: 'conversation', startedAt: 20, model: 'deepseek-flash' })
    cache.recordUsage('main-2', { inputTokens: 20, cacheReadTokens: 1900, outputTokens: 10 }, { at: 21 })
    cache.recordAttempt({ attemptId: 'aux-1', sessionId: 'report-session', purpose: 'compaction', startedAt: 12, model: 'deepseek-flash' })
    cache.recordUsage('aux-1', { inputTokens: 600, cacheReadTokens: 400, outputTokens: 30 }, { at: 13 })
    cache.recordPolicy({ eventId: 'write-other', sessionId: 'other-session', category: 'baseline-refresh', choice: 'hard', reason: 'memory-digest-changed', decidedAt: 6 })
    cache.recordAttempt({ attemptId: 'other-main', sessionId: 'other-session', purpose: 'conversation', startedAt: 8, model: 'deepseek-flash' })
    cache.recordUsage('other-main', { inputTokens: 50, cacheReadTokens: 450, outputTokens: 5 }, { at: 9 })
    cache.recordPolicy({ eventId: 'write-2', sessionId: 'report-session', category: 'baseline-refresh', choice: 'hard', reason: 'route-changed', decidedAt: 30 })
    cache.recordAttempt({ attemptId: 'main-3', sessionId: 'report-session', purpose: 'conversation', startedAt: 35, model: 'deepseek-flash' })
    cache.recordUsage('main-3', { inputTokens: 30, cacheReadTokens: 2970, outputTokens: 15 }, { at: 36 })
    cache.transition({ sessionId: 'report-session', epoch: 1, kind: 'shadow.projection', reason: 'seed', at: 6, data: { observed: 3, changes: 0, hardChanges: 0 } })
    cache.transition({ sessionId: 'report-session', epoch: 1, kind: 'shadow.projection', reason: 'append', at: 7, data: { changes: 2, hardChanges: 0, estTokens: 10, bytes: 44, withinBudget: true } })
    cache.transition({ sessionId: 'report-session', epoch: 1, kind: 'shadow.projection', reason: 'append', at: 8, data: { changes: 1, hardChanges: 0, estTokens: 200, bytes: 900, withinBudget: false } })
    cache.transition({ sessionId: 'report-session', epoch: 2, kind: 'shadow.projection', reason: 'rebase', at: 9, data: { changes: 3, hardChanges: 1 } })
    cache.close()
    ledgers.splice(ledgers.indexOf(cache), 1)
    const script = join(process.cwd(), 'scripts', 'cache-report.mjs')
    const result = spawnSync(process.execPath, [script, '--db', dbPath, '--json'], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    const report = JSON.parse(result.stdout) as {
      conversationUsage: Record<string, unknown>; auxiliaryUsage: Array<Record<string, unknown>>;
      usageByBaselinePhase: Array<Record<string, unknown>>; baselineWriteTiming: Array<Record<string, unknown>>
      shadowProjection: Record<string, unknown>
    }
    expect(report.conversationUsage).toMatchObject({ purpose: 'conversation', attempts: 4, observed: 4, uncached_input: 200, cache_read: 6220, output: 40 })
    expect(report.conversationUsage).toMatchObject({ pending: 0, no_usage_row: 0, unknown_no_usage: 0, unknown_breakdown: 0, unknown: 0 })
    expect(report.auxiliaryUsage).toEqual([expect.objectContaining({ purpose: 'compaction', attempts: 1, observed: 1, uncached_input: 600, cache_read: 400, output: 30 })])
    expect(report.usageByBaselinePhase).toEqual([
      expect.objectContaining({ sessionId: 'other-session', baselineWriteIndex: 1, precedingBaselineChoice: 'hard', phase: 'after-hard#1', attempts: 1, uncached_input: 50, cache_read: 450 }),
      expect.objectContaining({ sessionId: 'report-session', baselineWriteIndex: 1, precedingBaselineChoice: 'hard', phase: 'after-hard#1', attempts: 1, uncached_input: 100, cache_read: 900 }),
      expect.objectContaining({ sessionId: 'report-session', baselineWriteIndex: 1, precedingBaselineChoice: 'hard', phase: 'after-hard#2', attempts: 1, uncached_input: 20, cache_read: 1900 }),
      expect.objectContaining({ sessionId: 'report-session', baselineWriteIndex: 2, precedingBaselineChoice: 'hard', phase: 'after-hard#1', reason: 'route-changed', attempts: 1, uncached_input: 30, cache_read: 2970 }),
    ])
    expect(report.baselineWriteTiming).toEqual([
      expect.objectContaining({ sessionId: 'report-session', writeIndex: 1, at: 5, choice: 'hard', reason: 'memory-digest-changed', firstMainAttemptAfterMs: 5, firstMainUncachedInput: 100, firstMainCacheRead: 900 }),
      expect.objectContaining({ sessionId: 'other-session', writeIndex: 1, at: 6, choice: 'hard', reason: 'memory-digest-changed', firstMainAttemptAfterMs: 2, firstMainUncachedInput: 50, firstMainCacheRead: 450 }),
      expect.objectContaining({ sessionId: 'report-session', writeIndex: 2, at: 30, choice: 'hard', reason: 'route-changed', firstMainAttemptAfterMs: 5, firstMainUncachedInput: 30, firstMainCacheRead: 2970 }),
    ])
    expect(report.shadowProjection).toMatchObject({
      seed: 1, append: 2, rebase: 1, orderedChanges: 5, hardChanges: 1,
      estimatedOverlayTokens: 210, maxOverlayTokens: 200, withinBudgetPlans: 1, overBudgetPlans: 1,
      // Legacy rows only carry the single-batch flag; they are never upgraded
      // to a cumulative-budget verdict after the fact.
      budgetRebases: 0, hardRebases: 1, maxTailEstTokens: 0, cumulativeTailRows: 0, legacySingleBatchRows: 3,
    })
    expect((report.shadowProjection.plans as Array<Record<string, unknown>>).map(plan => [plan.kind, plan.epoch, plan.hardChanges])).toEqual([
      ['seed', 1, 0], ['append', 1, 0], ['append', 1, 0], ['rebase', 2, 1],
    ])
    expect(report.shadowProjection.plans).toEqual([
      expect.objectContaining({ kind: 'seed', trigger: null, tailEstTokens: null }),
      expect.objectContaining({ kind: 'append', trigger: null, tailEstTokens: null }),
      expect.objectContaining({ kind: 'append', trigger: null, tailEstTokens: null }),
      expect.objectContaining({ kind: 'rebase', trigger: null, tailEstTokens: null }),
    ])
  })
  it('report separates cumulative budget rebases from ordinary appends and legacy single-batch rows', () => {
    const { dbPath } = fixture()
    const cache = ledger(dbPath)
    cache.transition({ sessionId: 's', epoch: 1, kind: 'shadow.projection', reason: 'seed', at: 1, data: { observed: 2, changes: 0, hardChanges: 0 } })
    cache.transition({
      sessionId: 's', epoch: 1, kind: 'shadow.projection', reason: 'append', at: 2,
      data: { shadowOnly: true, observed: 3, changes: 1, hardChanges: 0, estTokens: 900, tailEstTokens: 900, budgetTokens: 2048, withinBudget: true },
    })
    // Two batches individually fit; the second crosses the accumulated budget
    // and is planned as a budget rebase with hardChanges = 0.
    cache.transition({
      sessionId: 's', epoch: 2, kind: 'shadow.projection', reason: 'rebase', at: 3,
      data: { shadowOnly: true, observed: 4, changes: 2, hardChanges: 0, trigger: 'overlay-budget', batchEstTokens: 1200, tailEstTokens: 2100, budgetTokens: 2048 },
    })
    cache.transition({
      sessionId: 's', epoch: 3, kind: 'shadow.projection', reason: 'rebase', at: 4,
      data: { shadowOnly: true, observed: 5, changes: 1, hardChanges: 1, trigger: 'hard-invalidation', tailEstTokens: 700 },
    })
    cache.transition({
      sessionId: 's', epoch: 3, kind: 'shadow.projection', reason: 'append', at: 5,
      data: { shadowOnly: true, observed: 6, changes: 1, hardChanges: 0, estTokens: 300, tailEstTokens: 300, budgetTokens: 2048, withinBudget: true },
    })
    cache.close()
    ledgers.splice(ledgers.indexOf(cache), 1)
    const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'cache-report.mjs'), '--db', dbPath, '--json'], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    const report = JSON.parse(result.stdout) as { shadowProjection: Record<string, unknown> & { plans: Array<Record<string, unknown>> } }
    expect(report.shadowProjection).toMatchObject({
      seed: 1, append: 2, rebase: 2, budgetRebases: 1, hardRebases: 1,
      orderedChanges: 4, hardChanges: 1,
      estimatedOverlayTokens: 1200, maxOverlayTokens: 900, withinBudgetPlans: 2, overBudgetPlans: 0,
      maxTailEstTokens: 2100, cumulativeTailRows: 4, legacySingleBatchRows: 0,
    })
    expect(report.shadowProjection.plans).toEqual([
      expect.objectContaining({ kind: 'seed', epoch: 1, trigger: null, tailEstTokens: null }),
      expect.objectContaining({ kind: 'append', epoch: 1, trigger: null, tailEstTokens: 900, batchEstTokens: null, withinBudget: true }),
      expect.objectContaining({ kind: 'rebase', epoch: 2, trigger: 'overlay-budget', tailEstTokens: 2100, batchEstTokens: 1200, withinBudget: null }),
      expect.objectContaining({ kind: 'rebase', epoch: 3, trigger: 'hard-invalidation', tailEstTokens: 700, batchEstTokens: null }),
      expect.objectContaining({ kind: 'append', epoch: 3, trigger: null, tailEstTokens: 300, batchEstTokens: null, withinBudget: true }),
    ])
  })
  it('report attributes usage and baseline writes to each adapter mount, including same-PID HMR remounts', () => {
    const { dir, dbPath } = fixture()
    const cache = ledger(dbPath)
    cache.recordAttempt({ attemptId: 'old-1', sessionId: 's', purpose: 'conversation', startedAt: 100 })
    cache.recordUsage('old-1', { inputTokens: 100, cacheReadTokens: 900, outputTokens: 10 }, { at: 101 })
    cache.recordPolicy({ eventId: 'w-old-hard', sessionId: 's', category: 'baseline-refresh', choice: 'hard', reason: 'first-baseline', decidedAt: 102 })
    cache.recordAttempt({ attemptId: 'old-2', sessionId: 's', purpose: 'conversation', startedAt: 110 })
    cache.recordUsage('old-2', { inputTokens: 20, cacheReadTokens: 1980, outputTokens: 10 }, { at: 111 })
    cache.recordAttempt({ attemptId: 'old-unknown', sessionId: 's', purpose: 'conversation', startedAt: 115 })
    cache.recordPolicy({ eventId: 'w-old-soft', sessionId: 's', category: 'baseline-refresh', choice: 'soft', reason: 'delta-changed', decidedAt: 170 })
    cache.recordPolicy({ eventId: 'w-old-noop', sessionId: 's', category: 'baseline-refresh', choice: 'noop-identical', reason: 'byte-identical', decidedAt: 175 })
    cache.recordAttempt({ attemptId: 'new-1', sessionId: 's', purpose: 'conversation', startedAt: 210 })
    cache.recordUsage('new-1', { inputTokens: 50, cacheReadTokens: 4950, outputTokens: 20 }, { at: 211 })
    cache.recordAttempt({ attemptId: 'aux', sessionId: 's', purpose: 'compaction', startedAt: 212 })
    cache.recordUsage('aux', { inputTokens: 500, cacheReadTokens: 500, outputTokens: 100 }, { at: 213 })
    // No completed mount action touched baseline delivery in this generation.
    cache.recordPolicy({ eventId: 'w-new-noop', sessionId: 's', category: 'baseline-refresh', choice: 'noop-identical', reason: 'byte-identical', decidedAt: 215 })
    cache.close()
    ledgers.splice(ledgers.indexOf(cache), 1)
    const stores = openStores(dir)
    try {
      stores.appendJournal({ at: 90, level: 'info', kind: 'boot', summary: 'adapter booted (tools: dynamic-import, historian: on)', data: { adapter: { version: '0.11.5-local.7', pid: 110, platform: 'linux', architecture: 'x64', runtime: { node: '24.0.0', electron: null } } } })
      stores.appendJournal({ at: 200, level: 'info', kind: 'boot', summary: 'adapter booted (tools: dynamic-import, historian: on)', data: { adapter: { version: '0.11.5-local.8', pid: 220, platform: 'win32', architecture: 'x64', runtime: { node: '24.15.0', electron: '44.0.0' } } } })
      // A same-PID remount is its own generation; only version/adapter differs.
      stores.appendJournal({ at: 250, level: 'info', kind: 'boot', summary: 'adapter booted (tools: dynamic-import, historian: on)', data: { adapter: { version: '0.11.5-local.9', pid: 220, platform: 'win32', architecture: 'x64', runtime: { node: '24.15.0', electron: '44.0.0' } } } })
      stores.appendJournal({ at: 251, level: 'info', kind: 'boot', summary: 'telemetry route attached for the browser half', data: { telemetry: '/mc-telemetry' } })
    } finally { stores.close() }
    const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'cache-report.mjs'), '--db', dbPath, '--json'], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    const report = JSON.parse(result.stdout) as {
      usageByAdapterMount: Array<Record<string, unknown> & { runtime: Record<string, unknown>; baselineWrites: Record<string, number> }>
      usageBeforeFirstMount: Record<string, number>
    }
    expect(report.usageByAdapterMount).toHaveLength(3)
    expect(report.usageByAdapterMount[0]).toMatchObject({
      mountIndex: 1, bootAt: 90, adapterVersion: '0.11.5-local.7', hostPid: 110, platform: 'linux', architecture: 'x64',
      runtime: { node: '24.0.0', electron: null }, baselineWrites: { hard: 1, soft: 1 },
      attempts: 3, observed: 2, pending: 1, no_usage_row: 1, unknown_no_usage: 0, unknown_breakdown: 0, unknown: 0,
      uncached_input: 120, cache_read: 2880, cache_write: 0, output: 20,
      weighted_cache_read_rate: 0.96,
    })
    expect(report.usageByAdapterMount[1]).toMatchObject({
      mountIndex: 2, bootAt: 200, adapterVersion: '0.11.5-local.8', hostPid: 220, baselineWrites: { hard: 0, soft: 0 },
      attempts: 1, observed: 1, pending: 0, unknown: 0, uncached_input: 50, cache_read: 4950, output: 20, weighted_cache_read_rate: 0.99,
    })
    // Same PID as mount 2 but a new plugin version: usage must not merge.
    expect(report.usageByAdapterMount[2]).toMatchObject({
      mountIndex: 3, bootAt: 250, adapterVersion: '0.11.5-local.9', hostPid: 220, baselineWrites: { hard: 0, soft: 0 },
      attempts: 0, observed: 0, pending: 0, unknown: 0, uncached_input: 0, cache_read: 0, weighted_cache_read_rate: null,
    })
    expect(report.usageByAdapterMount.reduce((total, mount) => total + mount.attempts, 0)).toBe(4)
    // Every conversation attempt is accounted for on exactly one mount:
    // observed + pending (still open in the ledger) + permanently unknown.
    for (const mount of report.usageByAdapterMount) {
      expect(mount.attempts).toBe(Number(mount.observed) + Number(mount.pending) + Number(mount.unknown))
    }
    expect(report.usageBeforeFirstMount).toMatchObject({ attempts: 0, observed: 0 })
  })
  it('report separates pending attempts from permanent unknown usage and applies late settlement per mount', () => {
    const { dir, dbPath } = fixture()
    const cache = ledger(dbPath)
    cache.recordAttempt({ attemptId: 'obs-1', sessionId: 's', purpose: 'conversation', startedAt: 110 })
    cache.recordUsage('obs-1', { inputTokens: 100, cacheReadTokens: 900, outputTokens: 10 }, { at: 111 })
    cache.finishAttempt('obs-1', 'tool-calls', 112)
    // No usage sample yet and the attempt is still open: in flight, may settle later.
    cache.recordAttempt({ attemptId: 'open-1', sessionId: 's', purpose: 'conversation', startedAt: 120 })
    cache.recordAttempt({ attemptId: 'open-late', sessionId: 's', purpose: 'conversation', startedAt: 130 })
    // A finished attempt with no usage sample is permanently unknown.
    cache.recordAttempt({ attemptId: 'finished-silent', sessionId: 's', purpose: 'conversation', startedAt: 140 })
    cache.finishAttempt('finished-silent', 'thrown:AbortError', 141)
    // A sample without cache-read tokens is also permanently unknown, not zero.
    cache.recordAttempt({ attemptId: 'partial', sessionId: 's', purpose: 'conversation', startedAt: 150 })
    cache.recordUsage('partial', { inputTokens: 500, outputTokens: 20 }, { at: 151 })
    cache.finishAttempt('partial', 'stop', 152)
    // An explicitly reported zero cache read is observed.
    cache.recordAttempt({ attemptId: 'zero-read', sessionId: 's', purpose: 'conversation', startedAt: 160 })
    cache.recordUsage('zero-read', { inputTokens: 50, cacheReadTokens: 0, outputTokens: 5 }, { at: 161 })
    cache.finishAttempt('zero-read', 'stop', 162)
    // Auxiliary calls use the same pending/unknown vocabulary but never enter conversation mounts.
    cache.recordAttempt({ attemptId: 'aux-open', sessionId: 's', purpose: 'compaction', startedAt: 170 })
    cache.recordAttempt({ attemptId: 'aux-obs', sessionId: 's', purpose: 'compaction', startedAt: 171 })
    cache.recordUsage('aux-obs', { inputTokens: 400, cacheReadTokens: 600, outputTokens: 30 }, { at: 172 })
    cache.finishAttempt('aux-obs', 'stop', 173)
    cache.close()
    ledgers.splice(ledgers.indexOf(cache), 1)
    const stores = openStores(dir)
    try {
      stores.appendJournal({ at: 100, level: 'info', kind: 'boot', summary: 'adapter booted (tools: dynamic-import, historian: on)', data: { adapter: { version: '0.11.5-local.10', pid: 330, platform: 'win32', architecture: 'x64', runtime: { node: '24.15.0', electron: '44.0.0' } } } })
    } finally { stores.close() }
    type ReportedUsage = Record<string, unknown> & {
      attempts: number; observed: number; pending: number; no_usage_row: number; unknown_no_usage: number;
      unknown_breakdown: number; unknown: number; uncached_input: number; cache_read: number; cache_write: number;
      output: number; weighted_cache_read_rate: number | null
    }
    const readReport = () => {
      const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'cache-report.mjs'), '--db', dbPath, '--json'], { encoding: 'utf8' })
      expect(result.status, result.stderr).toBe(0)
      return JSON.parse(result.stdout) as {
        conversationUsage: ReportedUsage; auxiliaryUsage: ReportedUsage[];
        usageByAdapterMount: Array<ReportedUsage & { mountIndex: number; adapterVersion: string }>
        usageBeforeFirstMount: ReportedUsage
      }
    }
    const before = readReport()
    expect(before.conversationUsage).toMatchObject({
      purpose: 'conversation', attempts: 6, observed: 2, pending: 2, no_usage_row: 3,
      unknown_no_usage: 1, unknown_breakdown: 1, unknown: 2,
      uncached_input: 150, cache_read: 900, cache_write: 0, output: 15, weighted_cache_read_rate: 0.857143,
    })
    expect(before.auxiliaryUsage).toEqual([expect.objectContaining({
      purpose: 'compaction', attempts: 2, observed: 1, pending: 1, no_usage_row: 1, unknown: 0,
      uncached_input: 400, cache_read: 600, output: 30, weighted_cache_read_rate: 0.6,
    })])
    expect(before.usageByAdapterMount).toHaveLength(1)
    expect(before.usageByAdapterMount[0]).toMatchObject({
      mountIndex: 1, adapterVersion: '0.11.5-local.10', attempts: 6, observed: 2, pending: 2,
      no_usage_row: 3, unknown_no_usage: 1, unknown_breakdown: 1, unknown: 2,
      uncached_input: 150, cache_read: 900, cache_write: 0, output: 15, weighted_cache_read_rate: 0.857143,
    })
    expect(before.usageBeforeFirstMount).toMatchObject({ attempts: 0, observed: 0, pending: 0, unknown: 0 })
    // Late settlement: one open attempt receives complete usage; the other
    // finishes without usage and moves from pending to permanent unknown.
    const reopened = ledger(dbPath)
    reopened.recordUsage('open-late', { inputTokens: 80, cacheReadTokens: 920, outputTokens: 15 }, { at: 190 })
    reopened.finishAttempt('open-late', 'stop', 191)
    reopened.finishAttempt('open-1', 'aborted', 192)
    reopened.close()
    ledgers.splice(ledgers.indexOf(reopened), 1)
    const after = readReport()
    expect(after.conversationUsage).toMatchObject({
      attempts: 6, observed: 3, pending: 0, no_usage_row: 2, unknown_no_usage: 2, unknown_breakdown: 1, unknown: 3,
      uncached_input: 230, cache_read: 1820, output: 30, weighted_cache_read_rate: 0.887805,
    })
    expect(after.usageByAdapterMount[0]).toMatchObject({
      attempts: 6, observed: 3, pending: 0, no_usage_row: 2, unknown_no_usage: 2, unknown_breakdown: 1, unknown: 3,
      uncached_input: 230, cache_read: 1820, output: 30, weighted_cache_read_rate: 0.887805,
    })
    expect(after.auxiliaryUsage).toEqual([expect.objectContaining({ purpose: 'compaction', attempts: 2, observed: 1, pending: 1, unknown: 0 })])
    for (const usage of [before.conversationUsage, after.conversationUsage, ...after.usageByAdapterMount]) {
      expect(usage.unknown).toBe(usage.unknown_no_usage + usage.unknown_breakdown)
      expect(usage.no_usage_row).toBe(usage.pending + usage.unknown_no_usage)
      expect(usage.attempts).toBe(usage.observed + usage.pending + usage.unknown)
    }
  })
  it('plans real-recall projections purely in shadow: additive tails, soft retirements, hard rebases and budget', () => {
    const rows = [
      { id: 1, projectPath: 'git:abc', category: 'CONFIG_VALUES', content: 'use port 8080', importance: 80, shareable: false },
      { id: 1, projectPath: 'git:abc', category: 'CONFIG_VALUES', content: 'duplicate row must not duplicate authority', importance: 80, shareable: false },
      { id: 2, projectPath: 'git:abc', category: 'USER_PREFERENCES', content: 'prefers tabs', importance: 60, shareable: true },
      { id: 3, projectPath: 'git:abc', category: 'CONSTRAINTS', content: 'decayed row', importance: 10, shareable: false },
      { id: 4, projectPath: 'git:abc', category: 'CONSTRAINTS', content: 'not visible any more', importance: 90, shareable: false },
    ]
    const view = semanticMemoriesFromRecall(rows, [3])
    expect(view).toHaveLength(4)
    const first = view.find(memory => memory.key.endsWith(':1'))!
    expect(first).toMatchObject({ state: 'active', content: 'use port 8080', category: 'CONFIG_VALUES', importance: 80, scope: 'project', authority: 'git:abc' })
    expect(view.find(memory => memory.key.endsWith(':2'))).toMatchObject({ scope: 'shared' })
    expect(view.find(memory => memory.key.endsWith(':3'))).toMatchObject({ state: 'retired', metadata: { reason: 'decay-archived' } })
    expect(view.find(memory => memory.key.endsWith(':3'))?.content).toBeUndefined()
    expect(view.find(memory => memory.key.endsWith(':4'))).toMatchObject({ state: 'active', content: 'not visible any more' })
    const tracker = new ShadowProjectionTracker()
    // Row 3 is still present in recall's eligibleRows and listed as retired by
    // scoring. The tracker sees row 4 as a new soft retirement below.
    expect(tracker.observe('s', view, 100)).toMatchObject({ kind: 'seed', epoch: 1, observed: 4, changes: 0, hardChanges: 0 })
    expect(tracker.has('s')).toBe(true)
    expect(tracker.observe('s', view, 101)).toBeUndefined()
    const changed = semanticMemoriesFromRecall([
      { ...rows[0]!, content: 'use port 9000' },
      rows[2]!,
      rows[3]!,
      rows[4]!,
      { id: 5, projectPath: 'git:abc', category: 'USER_PREFERENCES', content: 'prefers dark mode', importance: 55, shareable: false },
    ], [3, 4])
    const append = tracker.observe('s', changed, 102, 2048)
    expect(append).toMatchObject({ kind: 'append', epoch: 1, observed: 5, changes: 3, hardChanges: 0, ops: { assert: 1, correct: 1, retire: 1 } })
    if (append?.kind !== 'append') throw new Error('expected append plan')
    expect(append.overlay).toMatchObject({ budgetTokens: 2048, withinBudget: true })
    expect(append.overlay.bytes).toBeGreaterThan(0)
    expect(append.overlay.estTokens).toBeGreaterThan(0)
    expect(append.overlay.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(append.overlay.batchId).toMatch(/^shadow:[0-9a-f]{16}:1:[0-9a-f]{16}$/)
    expect(append.overlay.tailEstTokens).toBe(append.overlay.estTokens)
    expect(tracker.observe('s', changed, 103)).toBeUndefined()
    // The soft-retired key 4 is back unchanged: restore is an ordinary tail, not rebase.
    const restoredView = semanticMemoriesFromRecall([
      { ...rows[0]!, content: 'use port 9000' }, rows[2]!, rows[3]!, rows[4]!,
      { id: 5, projectPath: 'git:abc', category: 'USER_PREFERENCES', content: 'prefers dark mode', importance: 55, shareable: false },
    ], [3])
    const restored = tracker.observe('s', restoredView, 104)
    expect(restored).toMatchObject({ kind: 'append', epoch: 1, hardChanges: 0, changes: 1, ops: { assert: 0, correct: 0, retire: 0, restore: 1 } })
    if (restored?.kind !== 'append') throw new Error('expected append plan')
    expect(restored.overlay.withinBudget).toBe(true)
    expect(restored.overlay.tailEstTokens).toBe(append.overlay.tailEstTokens + restored.overlay.estTokens)
    // A small budget turns the same untrimmed tail into a budget-triggered
    // rebase: the new epoch materializes the current view and resets the tail.
    const budgetView = semanticMemoriesFromRecall([{ id: 9, projectPath: 'git:abc', category: 'CONFIG_VALUES', content: 'x'.repeat(4000), importance: 80, shareable: false }])
    expect(tracker.observe('budget', budgetView, 104)).toMatchObject({ kind: 'seed', epoch: 1 })
    const budgetChanged = semanticMemoriesFromRecall([
      { id: 9, projectPath: 'git:abc', category: 'CONFIG_VALUES', content: 'x'.repeat(4000), importance: 80, shareable: false },
      { id: 10, projectPath: 'git:abc', category: 'CONFIG_VALUES', content: 'y'.repeat(4000), importance: 80, shareable: false },
    ])
    const over = tracker.observe('budget', budgetChanged, 105, 16)
    expect(over).toMatchObject({
      kind: 'rebase', trigger: 'overlay-budget', epoch: 2, changes: 1, hardChanges: 0,
      ops: { assert: 1, correct: 0, retire: 0, restore: 0 }, budgetTokens: 16,
    })
    if (over?.kind !== 'rebase' || over.trigger !== 'overlay-budget') throw new Error('expected budget rebase')
    expect(over.batchEstTokens).toBeGreaterThan(16)
    expect(over.tailEstTokens).toBe(over.batchEstTokens)
    expect(tracker.observe('budget', budgetChanged, 106, 16)).toBeUndefined()
    // Removing all rows is never ignored as "nothing recalled": every active
    // head disappears without a retirement instruction and forces a rebase.
    const rebase = tracker.observe('s', [], 106)
    expect(rebase).toMatchObject({
      kind: 'rebase', trigger: 'hard-invalidation', epoch: 2, observed: 0, changes: 4, hardChanges: 4,
      tailEstTokens: restored.overlay.tailEstTokens,
    })
    if (rebase === undefined) throw new Error('expected rebase plan')
    expect(rebase.changes).toBeGreaterThanOrEqual(1)
    expect(tracker.observe('s', [], 107)).toBeUndefined()
    // Explicit hard invalidation is a rebase even if the semantic bytes match.
    const base = active({ content: 'secret' })
    expect(tracker.observe('t', [base], 200)).toMatchObject({ kind: 'seed', epoch: 1 })
    expect(tracker.observe('t', [{ ...base, hardInvalidation: true }], 201)).toMatchObject({
      kind: 'rebase', trigger: 'hard-invalidation', epoch: 2, hardChanges: 1, tailEstTokens: 0,
    })
    // LRU bound: an evicted session is simply seeded again, never corrupted.
    const bounded = new ShadowProjectionTracker(1)
    expect(bounded.observe('a', [base], 1)).toMatchObject({ kind: 'seed' })
    expect(bounded.observe('b', [base], 2)).toMatchObject({ kind: 'seed' })
    expect(bounded.size()).toBe(1)
    expect(bounded.has('a')).toBe(false)
    expect(bounded.observe('a', [base], 3)).toMatchObject({ kind: 'seed', epoch: 1 })
  })
  it('budgets the accumulated shadow tail: crossing rebases once, resets the tail, and a lowered budget triggers on the next change', () => {
    const key = (n: number) => logicalMemoryKey('project', 'git:budget', n)
    const m1 = active({ key: key(1), content: 'rule one' })
    const m2 = active({ key: key(2), content: 'a'.repeat(4000) })
    const m3 = active({ key: key(3), content: 'b'.repeat(4000) })
    const m4 = active({ key: key(4), content: 'small tail update' })
    const m5 = active({ key: key(5), content: 'another small update' })
    const tracker = new ShadowProjectionTracker()
    expect(tracker.observe('tail', [m1], 1, 1024)).toMatchObject({ kind: 'seed', epoch: 1 })
    const first = tracker.observe('tail', [m1, m2], 2, 100_000)
    expect(first).toMatchObject({ kind: 'append', epoch: 1, changes: 1, hardChanges: 0 })
    if (first?.kind !== 'append') throw new Error('expected first append plan')
    expect(first.overlay.tailEstTokens).toBe(first.overlay.estTokens)
    // Each 4,000-character batch fits on its own, but the second one pushes
    // the accumulated tail past the budget: plan a fresh epoch, not a bigger tail.
    const budget = Math.floor(first.overlay.estTokens * 1.5)
    const second = tracker.observe('tail', [m1, m2, m3], 3, budget)
    expect(second).toMatchObject({
      kind: 'rebase', trigger: 'overlay-budget', epoch: 2, changes: 1, hardChanges: 0,
      budgetTokens: budget, ops: { assert: 1, correct: 0, retire: 0, restore: 0 },
    })
    if (second?.kind !== 'rebase' || second.trigger !== 'overlay-budget') throw new Error('expected cumulative budget rebase')
    expect(second.batchEstTokens).toBeGreaterThan(0)
    expect(second.batchEstTokens).toBeLessThan(budget)
    expect(second.tailEstTokens).toBe(first.overlay.tailEstTokens + second.batchEstTokens)
    expect(second.tailEstTokens).toBeGreaterThan(budget)
    // The next change starts a fresh tail in epoch 2 and fits the same budget.
    const next = tracker.observe('tail', [m1, m2, m3, m4], 4, budget)
    expect(next).toMatchObject({ kind: 'append', epoch: 2, changes: 1, hardChanges: 0 })
    if (next?.kind !== 'append') throw new Error('expected append in the new epoch')
    expect(next.overlay.tailEstTokens).toBe(next.overlay.estTokens)
    expect(next.overlay.tailEstTokens).toBeLessThanOrEqual(budget)
    expect(next.overlay.withinBudget).toBe(true)
    // Lowering the budget below the existing tail triggers on the next change.
    const lower = next.overlay.tailEstTokens - 1
    const lowered = tracker.observe('tail', [m1, m2, m3, m4, m5], 5, lower)
    expect(lowered).toMatchObject({
      kind: 'rebase', trigger: 'overlay-budget', epoch: 3, changes: 1, hardChanges: 0, budgetTokens: lower,
    })
    if (lowered?.kind !== 'rebase' || lowered.trigger !== 'overlay-budget') throw new Error('expected lowered-budget rebase')
    expect(lowered.tailEstTokens).toBe(next.overlay.tailEstTokens + lowered.batchEstTokens)
    expect(lowered.tailEstTokens).toBeGreaterThan(lower)
    // With nothing changed, an exceeded budget alone invents no plan.
    expect(tracker.observe('tail', [m1, m2, m3, m4, m5], 6, lower)).toBeUndefined()
  })
  it('retires the accumulated tail on a hard-invalidation rebase and restarts the new epoch from zero', () => {
    const key = (n: number) => logicalMemoryKey('project', 'git:hardtail', n)
    const m1 = active({ key: key(1), content: 'stable rule' })
    const m2 = active({ key: key(2), content: 'x'.repeat(800) })
    const m3 = active({ key: key(3), content: 'y'.repeat(800) })
    const m4 = active({ key: key(4), content: 'fresh rule' })
    const tracker = new ShadowProjectionTracker()
    expect(tracker.observe('hard', [m1], 1, 4096)).toMatchObject({ kind: 'seed', epoch: 1 })
    const first = tracker.observe('hard', [m1, m2], 2, 4096)
    if (first?.kind !== 'append') throw new Error('expected first append plan')
    const second = tracker.observe('hard', [m1, m2, m3], 3, 4096)
    if (second?.kind !== 'append') throw new Error('expected second append plan')
    expect(first.overlay.tailEstTokens).toBeGreaterThan(0)
    expect(second.overlay.tailEstTokens).toBeGreaterThan(first.overlay.tailEstTokens)
    const hard = tracker.observe('hard', [{ ...m1, hardInvalidation: true }, m2, m3], 4, 4096)
    expect(hard).toMatchObject({
      kind: 'rebase', trigger: 'hard-invalidation', epoch: 2, changes: 1, hardChanges: 1,
      tailEstTokens: second.overlay.tailEstTokens,
    })
    if (hard?.kind !== 'rebase' || hard.trigger !== 'hard-invalidation') throw new Error('expected hard rebase')
    expect(hard).not.toHaveProperty('batchEstTokens')
    expect(hard).not.toHaveProperty('budgetTokens')
    const next = tracker.observe('hard', [m1, m2, m3, m4], 5, 4096)
    expect(next).toMatchObject({ kind: 'append', epoch: 2, changes: 1, hardChanges: 0 })
    if (next?.kind !== 'append') throw new Error('expected append after the hard rebase')
    expect(next.overlay.tailEstTokens).toBe(next.overlay.estTokens)
  })
  it('freezes one retryable overlay, confirms visible versions once, and rebases on urgent retirement', () => {
    const { dbPath } = fixture()
    const cache = ledger(dbPath)
    const A = active()
    const B = active({ key: logicalMemoryKey('project', 'git:abc', 8), content: 'new preference', category: 'USER_PREFERENCES' })
    cache.startEpoch({ sessionId: 's2', epoch: 1, startedAt: 10, startReason: 'session-start' })
    cache.saveSnapshot({ sessionId: 's2', epoch: 1, protocol: 1, capturedAt: 10, text: 'snapshot-one', estTokens: 3 })
    cache.installSnapshotProjection('s2', 1, [A], 10)
    expect(cache.observeProjection('s2', [A], 11)).toEqual([])
    expect(cache.prepareNextOverlay('s2', 1, 11)).toEqual({ kind: 'none' })
    // Two corrections before delivery coalesce to the newest value; the older
    // pending revision is confirmed by the same batch, never replayed later.
    expect(cache.observeProjection('s2', [active({ content: 'port 7000' })], 12)).toHaveLength(1)
    expect(cache.observeProjection('s2', [active({ content: 'port 9000' }), B], 13)).toHaveLength(2)
    expect(cache.pendingRevisions('s2')).toHaveLength(3)
    const prepared = cache.prepareNextOverlay('s2', 1, 14)
    expect(prepared.kind).toBe('prepared')
    if (prepared.kind !== 'prepared') throw new Error('expected overlay')
    expect(prepared.text).toContain('port 9000')
    expect(prepared.text).not.toContain('port 7000')
    expect(prepared.text).toContain('new preference')
    expect(prepared.reused).toBe(false)
    const retry = cache.prepareNextOverlay('s2', 1, 15)
    expect(retry).toMatchObject({ kind: 'prepared', reused: true, batchId: prepared.batchId, sha256: prepared.sha256, text: prepared.text })
    expect(cache.projectionHeads('s2').get(A.key)?.version).toBe(memoryVersion(A))
    expect(cache.confirmOverlay(prepared.batchId, 42, 16)).toBe(true)
    expect(cache.confirmOverlay(prepared.batchId, 42, 17)).toBe(false)
    expect(cache.projectionHeads('s2').get(A.key)?.version).toBe(memoryVersion(active({ content: 'port 9000' })))
    expect(cache.projectionHeads('s2').get(A.key)?.deliveredBy).toBe(prepared.batchId)
    expect(cache.pendingRevisions('s2')).toEqual([])
    expect(cache.prepareNextOverlay('s2', 1, 18)).toEqual({ kind: 'none' })
    // A sensitive retirement is not appended as an ordinary tail update.
    cache.observeProjection('s2', [active({ content: 'port 9000' }), { ...B, state: 'retired', content: undefined, hardInvalidation: true, metadata: { reason: 'consent-withdrawn' } }], 19)
    const urgent = cache.prepareNextOverlay('s2', 1, 20)
    expect(urgent).toMatchObject({ kind: 'rebase' })
    if (urgent.kind !== 'rebase') throw new Error('expected rebase')
    expect(urgent.hardRevisions).toHaveLength(1)
    // The atomic snapshot bakes the retirement: old pending is never delivered
    // as a separate overlay after the new generation starts.
    cache.startEpoch({ sessionId: 's2', epoch: 2, parentEpoch: 1, startedAt: 30, startReason: 'urgent-redaction' })
    cache.saveSnapshot({ sessionId: 's2', epoch: 2, protocol: 1, capturedAt: 30, text: 'snapshot-two', estTokens: 3 })
    cache.installSnapshotProjection('s2', 2, [active({ content: 'port 9000' })], 30)
    expect(cache.projectionHeads('s2').has(B.key)).toBe(false)
    expect(cache.pendingRevisions('s2')).toEqual([])
    expect(cache.prepareNextOverlay('s2', 2, 31)).toEqual({ kind: 'none' })
    expect(cache.snapshot('s2', 1)?.text).toBe('snapshot-one')
    expect(cache.snapshot('s2', 2)?.text).toBe('snapshot-two')
  })
})
