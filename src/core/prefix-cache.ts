/**
 * Prefix-cache ledger and byte-level protocol primitives.
 *
 * This module deliberately does NOT decide that a request is cacheable: only
 * the host can prove that the provider-ready serialization extends a previous
 * one. It provides the durable records, exact snapshots/overlays, and honest
 * usage accounting those decisions depend on. Policy mode defaults to audit.
 */
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { estimateTokens } from './compartments.ts'

export const PREFIX_CACHE_PROTOCOL = 1
export type PrefixCacheMode = 'off' | 'audit' | 'enforce'
export const DEFAULT_PREFIX_CACHE_MODE: PrefixCacheMode = 'audit'

/** Schema v11. Kept here so the store migration and the ledger share one DDL. */
export const PREFIX_CACHE_V11_DDL = `
CREATE TABLE IF NOT EXISTS prefix_epochs(
  session_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  parent_epoch INTEGER,
  provider TEXT,
  model TEXT,
  route_key TEXT,
  serializer_version TEXT,
  policy_hash TEXT,
  status TEXT NOT NULL CHECK(status IN ('active','sealed')),
  start_reason TEXT NOT NULL,
  trigger_ref TEXT,
  started_at INTEGER NOT NULL,
  sealed_at INTEGER,
  PRIMARY KEY(session_id, epoch)
);
CREATE UNIQUE INDEX IF NOT EXISTS prefix_epochs_one_active ON prefix_epochs(session_id) WHERE status = 'active';
CREATE TABLE IF NOT EXISTS prefix_snapshots(
  session_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  protocol INTEGER NOT NULL,
  captured_at INTEGER NOT NULL,
  text_zstd BLOB NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  est_tokens INTEGER NOT NULL,
  committed_at INTEGER,
  PRIMARY KEY(session_id, epoch)
);
CREATE TABLE IF NOT EXISTS memory_revisions(
  revision INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  memory_key TEXT NOT NULL,
  version TEXT NOT NULL,
  op TEXT NOT NULL CHECK(op IN ('assert','correct','retire','restore')),
  category TEXT,
  content TEXT,
  reason TEXT,
  hard_invalidation INTEGER NOT NULL DEFAULT 0,
  observed_at INTEGER NOT NULL,
  source_ref TEXT,
  delivered_batch TEXT
);
CREATE INDEX IF NOT EXISTS memory_revisions_session ON memory_revisions(session_id, revision);
CREATE TABLE IF NOT EXISTS projection_heads(
  session_id TEXT NOT NULL,
  memory_key TEXT NOT NULL,
  version TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active','retired')),
  source_epoch INTEGER NOT NULL,
  source_revision INTEGER,
  delivered_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(session_id, memory_key)
);
CREATE TABLE IF NOT EXISTS overlay_batches(
  batch_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  first_revision INTEGER NOT NULL,
  last_revision INTEGER NOT NULL,
  protocol INTEGER NOT NULL,
  text_zstd BLOB NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  est_tokens INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('prepared','committed')),
  created_at INTEGER NOT NULL,
  committed_at INTEGER,
  landing_seq INTEGER
);
CREATE TABLE IF NOT EXISTS cache_attempts(
  attempt_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn INTEGER,
  step INTEGER,
  purpose TEXT NOT NULL DEFAULT 'conversation',
  provider TEXT,
  model TEXT,
  route_key TEXT,
  epoch INTEGER,
  started_at INTEGER NOT NULL,
  completed_at INTEGER,
  starts_series INTEGER NOT NULL DEFAULT 0,
  previous_attempt_id TEXT,
  relation TEXT CHECK(relation IN ('extend','identical','new-epoch','violation','unverifiable','options-extend','options-identical','options-changed')),
  reason TEXT,
  prefix_sha256 TEXT,
  previous_prefix_sha256 TEXT,
  common_prefix_bytes INTEGER,
  stable_bytes INTEGER,
  tail_bytes INTEGER,
  outcome TEXT NOT NULL DEFAULT 'started'
);
CREATE INDEX IF NOT EXISTS cache_attempts_session ON cache_attempts(session_id, started_at);
CREATE TABLE IF NOT EXISTS cache_usage_samples(
  attempt_id TEXT PRIMARY KEY,
  source_seq INTEGER,
  input_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  fields_json TEXT NOT NULL,
  attribution TEXT NOT NULL CHECK(attribution IN ('exact','unknown')),
  unknown_reason TEXT,
  recorded_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS observer_heads(
  session_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  prefix_sha256 TEXT NOT NULL,
  stable_sha256 TEXT NOT NULL,
  stable_bytes INTEGER NOT NULL,
  system_sha256 TEXT NOT NULL,
  tools_sha256 TEXT NOT NULL,
  generation_sha256 TEXT NOT NULL,
  messages_json TEXT NOT NULL,
  total_bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(session_id, purpose)
);
CREATE TABLE IF NOT EXISTS cache_transitions(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT,
  epoch INTEGER,
  attempt_id TEXT,
  kind TEXT NOT NULL,
  reason TEXT,
  at INTEGER NOT NULL,
  data_json TEXT
);
CREATE INDEX IF NOT EXISTS cache_transitions_session ON cache_transitions(session_id, at);
CREATE TABLE IF NOT EXISTS policy_events(
  event_id TEXT PRIMARY KEY,
  session_id TEXT,
  epoch INTEGER,
  policy_hash TEXT,
  category TEXT NOT NULL,
  choice TEXT NOT NULL,
  reason TEXT,
  urgent INTEGER NOT NULL DEFAULT 0,
  decided_at INTEGER NOT NULL,
  effective_at INTEGER,
  ref TEXT,
  data_json TEXT
);
CREATE INDEX IF NOT EXISTS policy_events_session ON policy_events(session_id, decided_at);
CREATE TABLE IF NOT EXISTS policy_exposures(
  attempt_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  epoch INTEGER,
  at INTEGER NOT NULL,
  visible_revisions_json TEXT NOT NULL,
  stale_keys_json TEXT NOT NULL,
  retired_visible_json TEXT NOT NULL,
  pending_revisions INTEGER NOT NULL,
  max_lag_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shadow_cost_samples(
  attempt_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  epoch INTEGER,
  at INTEGER NOT NULL,
  actual_snapshot_tokens INTEGER,
  actual_overlay_tokens INTEGER,
  actual_total_estimate INTEGER,
  compressed_counterfactual_tokens INTEGER,
  duplicate_overlay_tokens INTEGER,
  frozen_overhead_tokens INTEGER,
  context_window INTEGER,
  pressure_pct REAL
);
CREATE TABLE IF NOT EXISTS outcome_labels(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_id TEXT NOT NULL,
  session_id TEXT,
  epoch INTEGER,
  attempt_id TEXT,
  source TEXT NOT NULL CHECK(source IN ('canary','user-feedback','task-check')),
  outcome TEXT NOT NULL,
  score REAL,
  scorer_version TEXT NOT NULL,
  arm TEXT,
  ref TEXT,
  recorded_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS experiment_assignments(
  session_id TEXT PRIMARY KEY,
  experiment TEXT NOT NULL,
  arm TEXT NOT NULL,
  assigned_at INTEGER NOT NULL,
  policy_hash TEXT,
  eligibility TEXT
);
`

export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).filter(key => record[key] !== undefined).sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

/**
 * Semantic identity only. Retrieval counters and hotness are intentionally
 * absent. The caller supplies the whole authoritative semantic view; relying
 * on updated_at alone misses same-millisecond and counter-preserving updates.
 */
export interface SemanticMemory {
  readonly key: string
  readonly state: 'active' | 'retired'
  readonly content?: string
  readonly category?: string
  readonly importance?: number
  readonly expiresAt?: number
  readonly scope?: string
  readonly authority?: string
  readonly metadata?: Readonly<Record<string, string | number | boolean | null>>
  readonly hardInvalidation?: boolean
}

export function memoryVersion(memory: SemanticMemory): string {
  // Explicit allowlist: runtime rows also carry hits/retrieval counters and
  // undefined fields; neither is allowed to perturb the semantic version.
  const semantic = {
    key: memory.key,
    state: memory.state,
    ...memory.content === undefined ? {} : { content: memory.content },
    ...memory.category === undefined ? {} : { category: memory.category },
    ...memory.importance === undefined ? {} : { importance: memory.importance },
    ...memory.expiresAt === undefined ? {} : { expiresAt: memory.expiresAt },
    ...memory.scope === undefined ? {} : { scope: memory.scope },
    ...memory.authority === undefined ? {} : { authority: memory.authority },
    ...memory.metadata === undefined ? {} : { metadata: memory.metadata },
  }
  return `v1:${sha256Hex(canonicalJson(semantic))}`
}

export function logicalMemoryKey(lane: 'project' | 'profile' | 'domain', owner: string, sourceId: number): string {
  if (!Number.isSafeInteger(sourceId) || sourceId <= 0) throw new Error('memory sourceId must be a positive safe integer')
  return `${lane}:${encodeURIComponent(owner)}:${String(sourceId)}`
}

export interface ProjectionChange {
  readonly key: string
  readonly op: 'assert' | 'correct' | 'retire' | 'restore'
  readonly version: string
  readonly category?: string
  readonly content?: string
  readonly reason?: string
  readonly hardInvalidation: boolean
}

/**
 * `current` must contain every key previously delivered. A missing key is a
 * retirement, never silently "unchanged". A hard invalidation is a routing
 * decision and is reported even when the semantic version did not change.
 */
export function diffProjection(
  previous: ReadonlyMap<string, SemanticMemory | DeliveredMemory>,
  current: ReadonlyMap<string, SemanticMemory>,
): ProjectionChange[] {
  const changes: ProjectionChange[] = []
  for (const [key, now] of current) {
    const before = previous.get(key)
    const version = memoryVersion(now)
    const priorVersion = before === undefined ? undefined : 'version' in before ? before.version : memoryVersion(before)
    const priorHard = before !== undefined && 'hardInvalidation' in before && before.hardInvalidation === true
    if (before !== undefined && priorVersion === version && now.hardInvalidation !== true) continue
    const op = now.state === 'active'
      ? before === undefined || before.state !== 'active' ? 'assert' : 'correct'
      : before?.state === 'retired' && !priorHard ? null : 'retire'
    if (now.state === 'retired' && before?.state === 'retired' && priorVersion === version) continue
    if (now.state === 'active' && op === 'assert' && before?.state === 'retired') {
      changes.push({ key, op: 'restore', version, category: now.category, content: now.content, hardInvalidation: now.hardInvalidation === true })
      continue
    }
    if (op === null) continue
    changes.push({
      key, op, version,
      ...now.category === undefined ? {} : { category: now.category },
      ...now.state === 'active' && now.content !== undefined ? { content: now.content } : {},
      ...now.state === 'retired' ? { reason: now.metadata?.reason === undefined ? 'retired' : String(now.metadata.reason) } : {},
      hardInvalidation: now.hardInvalidation === true,
    })
  }
  for (const [key, before] of previous) {
    if (current.has(key) || before.state === 'retired') continue
    changes.push({ key, op: 'retire', version: memoryVersion({ key, state: 'retired', metadata: { reason: 'missing-from-authority' } }), reason: 'missing-from-authority', hardInvalidation: true })
  }
  return changes.sort((a, b) => a.key.localeCompare(b.key))
}

/** The minimum state needed to compare a new authority view with what was delivered. */
export interface DeliveredMemory {
  readonly state: 'active' | 'retired'
  readonly version: string
}

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function escapeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** Authoritative replacement protocol; only old bytes and this new tail form the prompt. */
export function renderOverlay(batchId: string, epoch: number, changes: readonly ProjectionChange[]): string {
  if (!/^[A-Za-z0-9._:-]+$/.test(batchId)) throw new Error('invalid overlay batch id')
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error('invalid overlay epoch')
  if (changes.length === 0) return ''
  const lines = [`<magic-context-overlay protocol="${String(PREFIX_CACHE_PROTOCOL)}" id="${batchId}" epoch="${String(epoch)}">`]
  for (const change of changes) {
    const cat = change.category === undefined ? '' : ` category="${escapeAttribute(change.category)}"`
    if (change.op === 'retire') {
      lines.push(`  <memory-retired key="${escapeAttribute(change.key)}" version="${escapeAttribute(change.version)}" reason="${escapeAttribute(change.reason ?? 'retired')}"/>`)
    } else {
      if (change.content === undefined) throw new Error('active overlay change requires content')
      lines.push(`  <memory-state key="${escapeAttribute(change.key)}" version="${escapeAttribute(change.version)}" op="${change.op}"${cat}>${escapeText(change.content)}</memory-state>`)
    }
  }
  lines.push('</magic-context-overlay>')
  return lines.join('\n')
}

export interface PrefixComparison {
  readonly relation: 'identical' | 'extension' | 'changed'
  readonly commonBytes: number
  readonly previousBytes: number
  readonly currentBytes: number
}

/** Byte comparison, not a string/length heuristic. Call only on provider-ready bytes. */
export function compareWireBytes(previous: string | Uint8Array, current: string | Uint8Array): PrefixComparison {
  const left = typeof previous === 'string' ? Buffer.from(previous, 'utf8') : Buffer.from(previous)
  const right = typeof current === 'string' ? Buffer.from(current, 'utf8') : Buffer.from(current)
  const max = Math.min(left.length, right.length)
  let common = 0
  while (common < max && left[common] === right[common]) common++
  return {
    relation: common === left.length && common === right.length ? 'identical'
      : common === left.length ? 'extension' : 'changed',
    commonBytes: common,
    previousBytes: left.length,
    currentBytes: right.length,
  }
}

export type OptionsRelation = 'options-extend' | 'options-identical' | 'options-changed'
export interface RequestOptionsProjection {
  readonly stable: string
  readonly messages: readonly string[]
  readonly totalBytes: number
}
export interface OptionsComparison {
  readonly relation: OptionsRelation
  readonly commonBytes: number
  readonly stableBytes: number
  readonly currentBytes: number
  readonly firstDifference?: 'system' | 'tools' | 'generation-settings' | `message:${number}`
}

/**
 * Provider-neutral assembled options. These bytes are NOT provider-ready JSON:
 * adapters and same-role merging may rewrite them. The observer labels a match
 * as `options-*`, never as the proved `extend` relation.
 */
export function projectRequestOptions(options: {
  readonly system?: unknown; readonly tools?: unknown; readonly messages: readonly unknown[];
  readonly reasoningEffort?: unknown; readonly maxTokens?: unknown; readonly temperature?: unknown;
  readonly stop?: unknown; readonly toolHistory?: unknown; readonly model?: unknown;
}): RequestOptionsProjection {
  const stable = canonicalJson({
    system: options.system ?? null,
    tools: options.tools ?? null,
    reasoningEffort: options.reasoningEffort ?? null,
    maxTokens: options.maxTokens ?? null,
    temperature: options.temperature ?? null,
    stop: options.stop ?? null,
    toolHistory: options.toolHistory ?? null,
    model: options.model ?? null,
  })
  const messages = options.messages.map(canonicalJson)
  return { stable, messages, totalBytes: Buffer.byteLength([stable, ...messages].join('\n')) }
}

export function compareRequestOptions(previous: RequestOptionsProjection, current: RequestOptionsProjection): OptionsComparison {
  const stable = Buffer.byteLength(previous.stable)
  const currentBytes = current.totalBytes
  if (previous.stable !== current.stable) {
    const before = JSON.parse(previous.stable) as Record<string, unknown>
    const now = JSON.parse(current.stable) as Record<string, unknown>
    const firstDifference = ['system', 'tools', 'generation-settings'].find(candidate => {
      if (candidate === 'generation-settings') {
        return ['reasoningEffort', 'maxTokens', 'temperature', 'stop', 'toolHistory', 'model']
          .some(setting => canonicalJson(before[setting]) !== canonicalJson(now[setting]))
      }
      return canonicalJson(before[candidate]) !== canonicalJson(now[candidate])
    }) ?? 'system'
    return { relation: 'options-changed', commonBytes: 0, stableBytes: stable, currentBytes, firstDifference: firstDifference as 'system' | 'tools' | 'generation-settings' }
  }
  let common = stable
  for (let index = 0; index < previous.messages.length; index++) {
    const oldMessage = previous.messages[index]
    if (oldMessage === undefined || oldMessage !== current.messages[index]) {
      return { relation: 'options-changed', commonBytes: common, stableBytes: stable, currentBytes, firstDifference: `message:${index}` as `message:${number}` }
    }
    common += 1 + Buffer.byteLength(oldMessage)
  }
  return {
    relation: previous.messages.length === current.messages.length ? 'options-identical' : 'options-extend',
    commonBytes: common, stableBytes: stable, currentBytes,
  }
}

/**
 * Content-free durable fingerprint for cross-restart observation. Hashes and
 * byte lengths only: no prompts, tool schemas or messages are stored here.
 */
export interface RequestShape {
  readonly stableSha256: string
  readonly stableBytes: number
  readonly systemSha256: string
  readonly toolsSha256: string
  readonly generationSha256: string
  readonly messages: readonly { readonly sha256: string; readonly bytes: number }[]
  readonly totalBytes: number
}
export interface ObservedRequestHead {
  readonly attemptId: string
  readonly sha256: string
  readonly shape: RequestShape
}

export function shapeOfRequestOptions(projection: RequestOptionsProjection): RequestShape {
  const stable = JSON.parse(projection.stable) as Record<string, unknown>
  const generation = {
    reasoningEffort: stable.reasoningEffort,
    maxTokens: stable.maxTokens,
    temperature: stable.temperature,
    stop: stable.stop,
    toolHistory: stable.toolHistory,
    model: stable.model,
  }
  return {
    stableSha256: sha256Hex(projection.stable),
    stableBytes: Buffer.byteLength(projection.stable),
    systemSha256: sha256Hex(canonicalJson(stable.system)),
    toolsSha256: sha256Hex(canonicalJson(stable.tools)),
    generationSha256: sha256Hex(canonicalJson(generation)),
    messages: projection.messages.map(message => ({ sha256: sha256Hex(message), bytes: Buffer.byteLength(message) })),
    totalBytes: projection.totalBytes,
  }
}

/** Compare content-free shapes; results keep the `options-*` (not wire-proof) vocabulary. */
export function compareRequestShapes(previous: RequestShape, current: RequestShape): OptionsComparison {
  const currentBytes = current.totalBytes
  if (previous.stableSha256 !== current.stableSha256
    || previous.stableBytes !== current.stableBytes
    || previous.systemSha256 !== current.systemSha256
    || previous.toolsSha256 !== current.toolsSha256
    || previous.generationSha256 !== current.generationSha256) {
    const firstDifference = previous.systemSha256 !== current.systemSha256 ? 'system'
      : previous.toolsSha256 !== current.toolsSha256 ? 'tools' : 'generation-settings'
    return {
      relation: 'options-changed', commonBytes: 0, stableBytes: previous.stableBytes,
      currentBytes, firstDifference,
    }
  }
  let common = previous.stableBytes
  for (let index = 0; index < previous.messages.length; index++) {
    const before = previous.messages[index]!
    const now = current.messages[index]
    if (now === undefined || before.sha256 !== now.sha256 || before.bytes !== now.bytes) {
      return {
        relation: 'options-changed', commonBytes: common, stableBytes: previous.stableBytes,
        currentBytes, firstDifference: `message:${index}` as `message:${number}`,
      }
    }
    common += 1 + before.bytes
  }
  return {
    relation: previous.messages.length === current.messages.length ? 'options-identical' : 'options-extend',
    commonBytes: common, stableBytes: previous.stableBytes, currentBytes,
  }
}

export type UsageField = 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'outputTokens' | 'totalTokens'
export interface RawUsageLike {
  readonly inputTokens?: number | null
  readonly cacheReadTokens?: number | null
  readonly cacheWriteTokens?: number | null
  readonly outputTokens?: number | null
  readonly totalTokens?: number | null
}
export interface NormalizedUsage {
  readonly inputTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
  readonly reported: readonly UsageField[]
}

function tokenField(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined
}

/** Keep absence distinct from zero. Never synthesize cacheRead=0 for a silent provider. */
export function normalizeUsage(raw: RawUsageLike): NormalizedUsage {
  const fields: Record<UsageField, number | undefined> = {
    inputTokens: tokenField(raw.inputTokens),
    cacheReadTokens: tokenField(raw.cacheReadTokens),
    cacheWriteTokens: tokenField(raw.cacheWriteTokens),
    outputTokens: tokenField(raw.outputTokens),
    totalTokens: tokenField(raw.totalTokens),
  }
  const reported = (Object.keys(fields) as UsageField[]).filter(key => fields[key] !== undefined)
  return {
    ...fields.inputTokens === undefined ? {} : { inputTokens: fields.inputTokens },
    ...fields.cacheReadTokens === undefined ? {} : { cacheReadTokens: fields.cacheReadTokens },
    ...fields.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: fields.cacheWriteTokens },
    ...fields.outputTokens === undefined ? {} : { outputTokens: fields.outputTokens },
    ...fields.totalTokens === undefined ? {} : { totalTokens: fields.totalTokens },
    reported,
  }
}

export interface CacheUsageSummary {
  readonly attempts: number
  readonly observed: number
  readonly unknown: number
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly promptTokens: number
  readonly weightedCacheReadRate?: number
}

/**
 * Unknown samples stay in `unknown` and contribute no token arithmetic. Missing
 * cacheWrite is treated as zero only after cacheRead and input are reported;
 * the raw field-presence record remains available for provider-specific audit.
 */
export function summarizeCacheUsage(samples: readonly (NormalizedUsage | undefined)[]): CacheUsageSummary {
  let observed = 0
  let input = 0
  let read = 0
  let write = 0
  let output = 0
  for (const sample of samples) {
    if (sample?.inputTokens === undefined || sample?.cacheReadTokens === undefined) continue
    observed++
    input += sample.inputTokens
    read += sample.cacheReadTokens
    write += sample.cacheWriteTokens ?? 0
    output += sample.outputTokens ?? 0
  }
  const prompt = input + read + write
  return {
    attempts: samples.length,
    observed,
    unknown: samples.length - observed,
    inputTokens: input,
    cacheReadTokens: read,
    cacheWriteTokens: write,
    outputTokens: output,
    promptTokens: prompt,
    ...prompt > 0 ? { weightedCacheReadRate: read / prompt } : {},
  }
}

/**
 * Synthetic canary markers. Use unique non-sensitive tokens in isolated
 * evaluation sessions; the scorer reads the answer but returns only labels and
 * counts, never the answer text or raw markers.
 */
export interface CanaryExpectation {
  /** Every current authoritative marker must appear for a correct answer. */
  readonly latest: readonly string[]
  /** Superseded values: their presence is a stale-answer failure. */
  readonly stale?: readonly string[]
  /** Explicitly retracted values: highest-severity failure. */
  readonly retracted?: readonly string[]
}
export type CanaryOutcome = 'latest' | 'stale' | 'retracted-used' | 'missing'
export interface CanaryScore {
  readonly outcome: CanaryOutcome
  readonly score: 0 | 1
  readonly latestFound: number
  readonly latestTotal: number
  readonly staleFound: number
  readonly retractedFound: number
}

export function scoreCanaryAnswer(answer: string, expectation: CanaryExpectation): CanaryScore {
  const clean = (values: readonly string[] | undefined): readonly string[] => {
    const unique = [...new Set(values ?? [])]
    if (unique.some(value => typeof value !== 'string' || value.length === 0)) {
      throw new Error('canary markers must be non-empty strings')
    }
    return unique
  }
  const latest = clean(expectation.latest)
  const stale = clean(expectation.stale)
  const retracted = clean(expectation.retracted)
  if (latest.length === 0) throw new Error('a canary needs at least one current authoritative marker')
  const count = (markers: readonly string[]): number => markers.filter(marker => answer.includes(marker)).length
  const latestFound = count(latest)
  const staleFound = count(stale)
  const retractedFound = count(retracted)
  const outcome: CanaryOutcome = retractedFound > 0 ? 'retracted-used'
    : staleFound > 0 ? 'stale'
      : latestFound === latest.length ? 'latest' : 'missing'
  return {
    outcome, score: outcome === 'latest' ? 1 : 0, latestFound, latestTotal: latest.length,
    staleFound, retractedFound,
  }
}

function encodeText(text: string): Buffer {
  return zstdCompressSync(Buffer.from(text, 'utf8'))
}

function decodeText(blob: Uint8Array): string {
  return zstdDecompressSync(Buffer.from(blob)).toString('utf8')
}

export interface EpochInput {
  readonly sessionId: string
  readonly epoch: number
  readonly parentEpoch?: number
  readonly provider?: string
  readonly model?: string
  readonly routeKey?: string
  readonly serializerVersion?: string
  readonly policyHash?: string
  readonly startReason: string
  readonly triggerRef?: string
  readonly startedAt: number
}
export interface SnapshotRecord {
  readonly sessionId: string
  readonly epoch: number
  readonly protocol: number
  readonly capturedAt: number
  readonly text: string
  readonly sha256: string
  readonly bytes: number
  readonly estTokens: number
  readonly committedAt?: number
}

/**
 * Separate connection to the adapter-owned SQLite file. Every write here is
 * observational; none participates in provider delivery or feature writes.
 */
export class PrefixCacheLedger {
  readonly dbPath: string
  private readonly db: DatabaseSync
  private closed = false

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true })
    this.dbPath = dbPath
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;')
    this.db.exec(PREFIX_CACHE_V11_DDL)
    const revisionColumns = this.db.prepare('PRAGMA table_info(memory_revisions)').all() as Array<{ name: string }>
    if (!revisionColumns.some(column => column.name === 'delivered_batch')) {
      this.db.exec('ALTER TABLE memory_revisions ADD COLUMN delivered_batch TEXT')
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  startEpoch(input: EpochInput): void {
    this.tx(() => {
      this.db.prepare("UPDATE prefix_epochs SET status='sealed', sealed_at=? WHERE session_id=? AND status='active'")
        .run(input.startedAt, input.sessionId)
      this.db.prepare(`INSERT INTO prefix_epochs(session_id,epoch,parent_epoch,provider,model,route_key,serializer_version,policy_hash,status,start_reason,trigger_ref,started_at)
        VALUES(?,?,?,?,?,?,?,?,'active',?,?,?)`).run(
        input.sessionId, input.epoch, input.parentEpoch ?? null, input.provider ?? null, input.model ?? null,
        input.routeKey ?? null, input.serializerVersion ?? null, input.policyHash ?? null,
        input.startReason, input.triggerRef ?? null, input.startedAt,
      )
    })
  }

  sealEpoch(sessionId: string, epoch: number, at: number): void {
    this.db.prepare("UPDATE prefix_epochs SET status='sealed', sealed_at=? WHERE session_id=? AND epoch=? AND status='active'")
      .run(at, sessionId, epoch)
  }

  /** Insert-once exact bytes. A conflicting retry is accepted only if byte-identical. */
  saveSnapshot(input: SnapshotRecord): SnapshotRecord {
    const bytes = Buffer.from(input.text, 'utf8')
    const sha = sha256Hex(bytes)
    return this.tx(() => {
      const existing = this.db.prepare('SELECT * FROM prefix_snapshots WHERE session_id=? AND epoch=?')
        .get(input.sessionId, input.epoch) as Record<string, unknown> | undefined
      if (existing !== undefined) {
        if (existing.sha256 !== sha) throw new Error('immutable snapshot conflict: bytes differ for the same epoch')
        return this.toSnapshot(existing)
      }
      this.db.prepare(`INSERT INTO prefix_snapshots(session_id,epoch,protocol,captured_at,text_zstd,sha256,bytes,est_tokens,committed_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(
        input.sessionId, input.epoch, input.protocol, input.capturedAt, encodeText(input.text), sha,
        bytes.length, input.estTokens, input.committedAt ?? null,
      )
      return { ...input, sha256: sha, bytes: bytes.length }
    })
  }

  snapshot(sessionId: string, epoch: number): SnapshotRecord | undefined {
    const row = this.db.prepare('SELECT * FROM prefix_snapshots WHERE session_id=? AND epoch=?').get(sessionId, epoch) as
      Record<string, unknown> | undefined
    return row === undefined ? undefined : this.toSnapshot(row)
  }

  private toSnapshot(row: Record<string, unknown>): SnapshotRecord {
    const committedAt = row.committed_at
    return {
      sessionId: String(row.session_id), epoch: Number(row.epoch), protocol: Number(row.protocol),
      capturedAt: Number(row.captured_at), text: decodeText(row.text_zstd as Uint8Array),
      sha256: String(row.sha256), bytes: Number(row.bytes), estTokens: Number(row.est_tokens),
      ...committedAt === null || committedAt === undefined ? {} : { committedAt: Number(committedAt) },
    }
  }

  appendRevision(input: {
    sessionId: string; memoryKey: string; version: string; op: 'assert' | 'correct' | 'retire' | 'restore';
    category?: string; content?: string; reason?: string; hardInvalidation?: boolean; observedAt: number; sourceRef?: string
  }): number {
    const result = this.db.prepare(`INSERT INTO memory_revisions(session_id,memory_key,version,op,category,content,reason,hard_invalidation,observed_at,source_ref)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
      input.sessionId, input.memoryKey, input.version, input.op, input.category ?? null, input.content ?? null,
      input.reason ?? null, input.hardInvalidation === true ? 1 : 0, input.observedAt, input.sourceRef ?? null,
    )
    return Number(result.lastInsertRowid)
  }

  /** What the model has actually been given in this session (snapshot or committed batch). */
  projectionHeads(sessionId: string): Map<string, DeliveredMemory & { sourceEpoch: number; deliveredBy: string }> {
    const rows = this.db.prepare('SELECT memory_key,version,state,source_epoch,delivered_by FROM projection_heads WHERE session_id=? ORDER BY memory_key')
      .all(sessionId) as Array<{ memory_key: string; version: string; state: 'active' | 'retired'; source_epoch: number; delivered_by: string }>
    return new Map(rows.map(row => [row.memory_key, {
      version: row.version, state: row.state, sourceEpoch: row.source_epoch, deliveredBy: row.delivered_by,
    }]))
  }

  /**
   * Install the authority view captured by a new snapshot. Any pending tail
   * revisions are baked into this generation and therefore confirmed without
   * ever being sent as separate overlays. Heads absent from the new view are
   * removed; if they become visible again that is a new assertion.
   */
  installSnapshotProjection(sessionId: string, epoch: number, memories: readonly SemanticMemory[], at: number): void {
    this.tx(() => {
      const snapshot = this.db.prepare('SELECT 1 AS ok FROM prefix_snapshots WHERE session_id=? AND epoch=?').get(sessionId, epoch)
      if (snapshot === undefined) throw new Error('snapshot must be persisted before installing its projection')
      this.db.prepare('DELETE FROM projection_heads WHERE session_id=?').run(sessionId)
      const insert = this.db.prepare(`INSERT INTO projection_heads(session_id,memory_key,version,state,source_epoch,source_revision,delivered_by,updated_at)
        VALUES(?,?,?,?,?,NULL,?,?)`)
      const seen = new Set<string>()
      for (const memory of memories) {
        if (seen.has(memory.key)) throw new Error(`duplicate memory key in snapshot projection: ${memory.key}`)
        seen.add(memory.key)
        insert.run(sessionId, memory.key, memoryVersion(memory), memory.state, epoch, `snapshot:${String(epoch)}`, at)
      }
      this.db.prepare('UPDATE memory_revisions SET delivered_batch=? WHERE session_id=? AND delivered_batch IS NULL')
        .run(`snapshot:${String(epoch)}`, sessionId)
    })
  }

  /**
   * Observe authoritative current memory states for one session. Only semantic
   * changes become revisions; hard invalidation stays pending for a rebase and
   * is never silently rendered as an ordinary additive update.
   */
  observeProjection(sessionId: string, current: readonly SemanticMemory[], at: number): ProjectionChange[] {
    const previous = this.projectionHeads(sessionId)
    const changes = diffProjection(previous, new Map(current.map(memory => [memory.key, memory])))
    if (changes.length === 0) return changes
    this.tx(() => {
      for (const change of changes) {
        this.db.prepare(`INSERT INTO memory_revisions(session_id,memory_key,version,op,category,content,reason,hard_invalidation,observed_at)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(
          sessionId, change.key, change.version, change.op, change.category ?? null,
          change.op === 'retire' ? null : change.content ?? null, change.reason ?? null,
          change.hardInvalidation ? 1 : 0, at,
        )
      }
    })
    return changes
  }

  pendingRevisions(sessionId: string): Array<{
    revision: number; memoryKey: string; version: string; op: 'assert' | 'correct' | 'retire' | 'restore';
    category?: string; content?: string; reason?: string; hardInvalidation: boolean; observedAt: number
  }> {
    const rows = this.db.prepare(`SELECT revision,memory_key,version,op,category,content,reason,hard_invalidation,observed_at
      FROM memory_revisions WHERE session_id=? AND delivered_batch IS NULL ORDER BY revision`).all(sessionId) as Array<Record<string, unknown>>
    return rows.map(row => ({
      revision: Number(row.revision), memoryKey: String(row.memory_key), version: String(row.version),
      op: String(row.op) as 'assert' | 'correct' | 'retire' | 'restore',
      ...row.category === null || row.category === undefined ? {} : { category: String(row.category) },
      ...row.content === null || row.content === undefined ? {} : { content: String(row.content) },
      ...row.reason === null || row.reason === undefined ? {} : { reason: String(row.reason) },
      hardInvalidation: Number(row.hard_invalidation) !== 0, observedAt: Number(row.observed_at),
    }))
  }

  /**
   * Return the already-prepared immutable batch if present (crash/retry reuses
   * the same bytes), otherwise freeze all currently pending ordinary revisions
   * into one new batch. Any pending hard invalidation requires a new epoch.
   */
  prepareNextOverlay(sessionId: string, epoch: number, at: number):
    | { readonly kind: 'none' }
    | { readonly kind: 'rebase'; readonly hardRevisions: readonly number[] }
    | { readonly kind: 'prepared'; readonly batchId: string; readonly text: string; readonly sha256: string; readonly bytes: number; readonly estTokens: number; readonly revisions: readonly number[]; readonly reused: boolean } {
    const pending = this.pendingRevisions(sessionId)
    const hard = pending.filter(revision => revision.hardInvalidation).map(revision => revision.revision)
    if (hard.length > 0) return { kind: 'rebase', hardRevisions: hard }
    const existing = this.db.prepare("SELECT batch_id,sha256,bytes,est_tokens,text_zstd,first_revision,last_revision FROM overlay_batches WHERE session_id=? AND epoch=? AND state='prepared' ORDER BY created_at DESC LIMIT 1")
      .get(sessionId, epoch) as { batch_id: string; sha256: string; bytes: number; est_tokens: number; text_zstd: Uint8Array; first_revision: number; last_revision: number } | undefined
    if (existing !== undefined) {
      return {
        kind: 'prepared', batchId: existing.batch_id, sha256: existing.sha256, bytes: existing.bytes,
        estTokens: existing.est_tokens, text: decodeText(existing.text_zstd), reused: true,
        revisions: pending.filter(item => item.revision >= existing.first_revision && item.revision <= existing.last_revision).map(item => item.revision),
      }
    }
    if (pending.length === 0) return { kind: 'none' }
    const latest = new Map<string, typeof pending[number]>()
    for (const revision of pending) latest.set(revision.memoryKey, revision)
    const selected = [...latest.values()].sort((left, right) => left.revision - right.revision)
    const first = selected[0]!.revision
    const last = selected[selected.length - 1]!.revision
    const batchId = `mcov:${sha256Hex(sessionId).slice(0, 16)}:${String(epoch)}:${String(first)}-${String(last)}`
    const text = renderOverlay(batchId, epoch, selected.map(revision => ({
      key: revision.memoryKey, version: revision.version, op: revision.op,
      ...revision.category === undefined ? {} : { category: revision.category },
      ...revision.op === 'retire' || revision.content === undefined ? {} : { content: revision.content },
      ...revision.op === 'retire' ? { reason: revision.reason ?? 'retired' } : {},
      hardInvalidation: false,
    })))
    const estTokens = estimateTokens(text)
    const saved = this.prepareOverlay({ batchId, sessionId, epoch, firstRevision: first, lastRevision: last, text, estTokens, createdAt: at })
    return { kind: 'prepared', batchId, text, sha256: saved.sha256, bytes: saved.bytes, estTokens, revisions: selected.map(item => item.revision), reused: false }
  }

  /**
   * Confirm that the immutable batch landed in session history. The state
   * update and visible-version advance share one SQLite transaction; a crash
   * before confirmation only retries the same prepared batch.
   */
  confirmOverlay(batchId: string, landingSeq: number | undefined, at: number): boolean {
    return this.tx(() => {
      const batch = this.db.prepare('SELECT * FROM overlay_batches WHERE batch_id=?').get(batchId) as
        { session_id: string; epoch: number; first_revision: number; last_revision: number; state: string } | undefined
      if (batch === undefined) return false
      if (batch.state === 'committed') return false
      this.db.prepare("UPDATE overlay_batches SET state='committed', committed_at=COALESCE(committed_at,?), landing_seq=COALESCE(landing_seq,?) WHERE batch_id=?")
        .run(at, landingSeq ?? null, batchId)
      // Earlier pending revisions for a key overwritten before delivery are
      // covered by the same immutable batch and confirmed with it.
      const revisions = this.db.prepare(`SELECT revision,memory_key,version,op FROM memory_revisions
        WHERE session_id=? AND delivered_batch IS NULL AND (
          revision BETWEEN ? AND ? OR (
            revision < ? AND memory_key IN (
              SELECT memory_key FROM memory_revisions WHERE session_id=? AND revision BETWEEN ? AND ?
            )
          )
        ) ORDER BY revision`).all(
        batch.session_id, batch.first_revision, batch.last_revision, batch.first_revision,
        batch.session_id, batch.first_revision, batch.last_revision,
      ) as Array<{ revision: number; memory_key: string; version: string; op: string }>
      const upsert = this.db.prepare(`INSERT INTO projection_heads(session_id,memory_key,version,state,source_epoch,source_revision,delivered_by,updated_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(session_id,memory_key) DO UPDATE SET
          version=excluded.version,state=excluded.state,source_epoch=excluded.source_epoch,
          source_revision=excluded.source_revision,delivered_by=excluded.delivered_by,updated_at=excluded.updated_at`)
      const mark = this.db.prepare('UPDATE memory_revisions SET delivered_batch=? WHERE revision=? AND delivered_batch IS NULL')
      for (const revision of revisions) {
        upsert.run(batch.session_id, revision.memory_key, revision.version, revision.op === 'retire' ? 'retired' : 'active',
          batch.epoch, revision.revision, batchId, at)
        mark.run(batchId, revision.revision)
      }
      return true
    })
  }

  prepareOverlay(input: {
    batchId: string; sessionId: string; epoch: number; firstRevision: number; lastRevision: number;
    text: string; estTokens: number; createdAt: number
  }): { batchId: string; sha256: string; bytes: number } {
    const bytes = Buffer.from(input.text, 'utf8')
    const sha = sha256Hex(bytes)
    this.db.prepare(`INSERT OR IGNORE INTO overlay_batches(batch_id,session_id,epoch,first_revision,last_revision,protocol,text_zstd,sha256,bytes,est_tokens,state,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,'prepared',?)`).run(
      input.batchId, input.sessionId, input.epoch, input.firstRevision, input.lastRevision,
      PREFIX_CACHE_PROTOCOL, encodeText(input.text), sha, bytes.length, input.estTokens, input.createdAt,
    )
    const row = this.db.prepare('SELECT sha256,bytes FROM overlay_batches WHERE batch_id=?').get(input.batchId) as { sha256: string; bytes: number }
    if (row.sha256 !== sha) throw new Error('immutable overlay conflict: bytes differ for the same batch id')
    return { batchId: input.batchId, sha256: sha, bytes: bytes.length }
  }

  commitOverlay(batchId: string, landingSeq: number | undefined, at: number): boolean {
    // Retained as the low-level spelling used by earlier ledger tests; it is
    // the same transaction that advances visible memory versions.
    return this.confirmOverlay(batchId, landingSeq, at)
  }

  overlayText(batchId: string): string | undefined {
    const row = this.db.prepare('SELECT text_zstd FROM overlay_batches WHERE batch_id=?').get(batchId) as { text_zstd: Uint8Array } | undefined
    return row === undefined ? undefined : decodeText(row.text_zstd)
  }

  recordAttempt(input: {
    attemptId: string; sessionId: string; purpose?: string; startedAt: number; provider?: string; model?: string;
    routeKey?: string; epoch?: number; turn?: number; step?: number; startsSeries?: boolean; previousAttemptId?: string;
    relation?: 'extend' | 'identical' | 'new-epoch' | 'violation' | 'unverifiable' | OptionsRelation; reason?: string;
    prefixSha256?: string; previousPrefixSha256?: string; commonPrefixBytes?: number; stableBytes?: number; tailBytes?: number
  }): void {
    if (input.relation === 'extend' && input.commonPrefixBytes !== input.stableBytes) {
      throw new Error('attempt claims extension but byte comparison does not cover the stable prefix')
    }
    this.db.prepare(`INSERT INTO cache_attempts(attempt_id,session_id,turn,step,purpose,provider,model,route_key,epoch,started_at,starts_series,previous_attempt_id,relation,reason,prefix_sha256,previous_prefix_sha256,common_prefix_bytes,stable_bytes,tail_bytes)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      input.attemptId, input.sessionId, input.turn ?? null, input.step ?? null, input.purpose ?? 'conversation',
      input.provider ?? null, input.model ?? null, input.routeKey ?? null, input.epoch ?? null, input.startedAt,
      input.startsSeries === true ? 1 : 0, input.previousAttemptId ?? null, input.relation ?? null, input.reason ?? null,
      input.prefixSha256 ?? null, input.previousPrefixSha256 ?? null, input.commonPrefixBytes ?? null, input.stableBytes ?? null, input.tailBytes ?? null,
    )
  }

  finishAttempt(attemptId: string, outcome: string, at: number): void {
    this.db.prepare('UPDATE cache_attempts SET completed_at=COALESCE(completed_at,?), outcome=? WHERE attempt_id=?').run(at, outcome, attemptId)
  }

  /** Latest assembled-options fingerprint per session/purpose, surviving restarts. */
  loadObserverHead(sessionId: string, purpose: string): ObservedRequestHead | undefined {
    const row = this.db.prepare('SELECT * FROM observer_heads WHERE session_id=? AND purpose=?').get(sessionId, purpose) as
      Record<string, unknown> | undefined
    if (row === undefined) return undefined
    const messages = JSON.parse(String(row.messages_json)) as Array<{ sha256: string; bytes: number }>
    return {
      attemptId: String(row.attempt_id),
      sha256: String(row.prefix_sha256),
      shape: {
        stableSha256: String(row.stable_sha256), stableBytes: Number(row.stable_bytes),
        systemSha256: String(row.system_sha256), toolsSha256: String(row.tools_sha256),
        generationSha256: String(row.generation_sha256), messages, totalBytes: Number(row.total_bytes),
      },
    }
  }

  saveObserverHead(sessionId: string, purpose: string, head: ObservedRequestHead, at: number): void {
    const shape = head.shape
    this.db.prepare(`INSERT INTO observer_heads(session_id,purpose,attempt_id,prefix_sha256,stable_sha256,stable_bytes,system_sha256,tools_sha256,generation_sha256,messages_json,total_bytes,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(session_id,purpose) DO UPDATE SET attempt_id=excluded.attempt_id,prefix_sha256=excluded.prefix_sha256,
        stable_sha256=excluded.stable_sha256,stable_bytes=excluded.stable_bytes,system_sha256=excluded.system_sha256,
        tools_sha256=excluded.tools_sha256,generation_sha256=excluded.generation_sha256,messages_json=excluded.messages_json,
        total_bytes=excluded.total_bytes,updated_at=excluded.updated_at`).run(
      sessionId, purpose, head.attemptId, head.sha256, shape.stableSha256, shape.stableBytes,
      shape.systemSha256, shape.toolsSha256, shape.generationSha256, JSON.stringify(shape.messages), shape.totalBytes, at,
    )
  }

  /** Idempotent per attempt; contradictory duplicate usage is rejected. */
  recordUsage(attemptId: string, raw: RawUsageLike, meta: { at: number; sourceSeq?: number; attribution?: 'exact' | 'unknown'; unknownReason?: string }): NormalizedUsage {
    const normalized = normalizeUsage(raw)
    const fields = JSON.stringify(normalized)
    return this.tx(() => {
      const prior = this.db.prepare('SELECT fields_json FROM cache_usage_samples WHERE attempt_id=?').get(attemptId) as { fields_json: string } | undefined
      if (prior !== undefined) {
        if (prior.fields_json !== fields) throw new Error('immutable usage conflict for attempt')
        return normalized
      }
      this.db.prepare(`INSERT INTO cache_usage_samples(attempt_id,source_seq,input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,total_tokens,fields_json,attribution,unknown_reason,recorded_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
        attemptId, meta.sourceSeq ?? null, normalized.inputTokens ?? null, normalized.cacheReadTokens ?? null,
        normalized.cacheWriteTokens ?? null, normalized.outputTokens ?? null, normalized.totalTokens ?? null,
        fields, meta.attribution ?? 'exact', meta.unknownReason ?? null, meta.at,
      )
      return normalized
    })
  }

  transition(input: { sessionId?: string; epoch?: number; attemptId?: string; kind: string; reason?: string; at: number; data?: Record<string, unknown> }): void {
    this.db.prepare('INSERT INTO cache_transitions(session_id,epoch,attempt_id,kind,reason,at,data_json) VALUES(?,?,?,?,?,?,?)')
      .run(input.sessionId ?? null, input.epoch ?? null, input.attemptId ?? null, input.kind, input.reason ?? null, input.at, input.data === undefined ? null : JSON.stringify(input.data))
  }

  recordPolicy(input: {
    eventId: string; category: string; choice: string; decidedAt: number; sessionId?: string; epoch?: number;
    policyHash?: string; reason?: string; urgent?: boolean; effectiveAt?: number; ref?: string; data?: Record<string, unknown>
  }): void {
    this.db.prepare(`INSERT OR IGNORE INTO policy_events(event_id,session_id,epoch,policy_hash,category,choice,reason,urgent,decided_at,effective_at,ref,data_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      input.eventId, input.sessionId ?? null, input.epoch ?? null, input.policyHash ?? null, input.category, input.choice,
      input.reason ?? null, input.urgent === true ? 1 : 0, input.decidedAt, input.effectiveAt ?? null, input.ref ?? null,
      input.data === undefined ? null : JSON.stringify(input.data),
    )
  }

  recordExposure(input: {
    attemptId: string; sessionId: string; epoch?: number; at: number; visibleRevisions: readonly number[];
    staleKeys?: readonly string[]; retiredVisible?: readonly string[]; pendingRevisions: number; maxLagMs: number
  }): void {
    this.db.prepare(`INSERT INTO policy_exposures(attempt_id,session_id,epoch,at,visible_revisions_json,stale_keys_json,retired_visible_json,pending_revisions,max_lag_ms)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(
      input.attemptId, input.sessionId, input.epoch ?? null, input.at, JSON.stringify(input.visibleRevisions),
      JSON.stringify(input.staleKeys ?? []), JSON.stringify(input.retiredVisible ?? []), input.pendingRevisions, input.maxLagMs,
    )
  }

  recordShadowCost(input: {
    attemptId: string; sessionId: string; at: number; epoch?: number; actualSnapshotTokens: number; actualOverlayTokens: number;
    actualTotalEstimate: number; compressedCounterfactualTokens: number; duplicateOverlayTokens: number;
    frozenOverheadTokens: number; contextWindow?: number; pressurePct?: number
  }): void {
    this.db.prepare(`INSERT OR IGNORE INTO shadow_cost_samples(attempt_id,session_id,epoch,at,actual_snapshot_tokens,actual_overlay_tokens,actual_total_estimate,compressed_counterfactual_tokens,duplicate_overlay_tokens,frozen_overhead_tokens,context_window,pressure_pct)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      input.attemptId, input.sessionId, input.epoch ?? null, input.at, input.actualSnapshotTokens, input.actualOverlayTokens,
      input.actualTotalEstimate, input.compressedCounterfactualTokens, input.duplicateOverlayTokens, input.frozenOverheadTokens,
      input.contextWindow ?? null, input.pressurePct ?? null,
    )
  }

  recordOutcome(input: {
    subjectId: string; source: 'canary' | 'user-feedback' | 'task-check'; outcome: string; scorerVersion: string;
    recordedAt: number; score?: number; arm?: string; sessionId?: string; epoch?: number; attemptId?: string; ref?: string
  }): void {
    this.db.prepare(`INSERT INTO outcome_labels(subject_id,session_id,epoch,attempt_id,source,outcome,score,scorer_version,arm,ref,recorded_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
      input.subjectId, input.sessionId ?? null, input.epoch ?? null, input.attemptId ?? null, input.source,
      input.outcome, input.score ?? null, input.scorerVersion, input.arm ?? null, input.ref ?? null, input.recordedAt,
    )
  }

  usageFor(sessionId: string, purpose = 'conversation'): Array<{ attemptId: string; usage?: NormalizedUsage }> {
    const rows = this.db.prepare(`SELECT a.attempt_id,s.fields_json FROM cache_attempts a LEFT JOIN cache_usage_samples s ON s.attempt_id=a.attempt_id
      WHERE a.session_id=? AND a.purpose=? ORDER BY a.started_at,a.attempt_id`).all(sessionId, purpose) as Array<{ attempt_id: string; fields_json: string | null }>
    return rows.map(row => ({ attemptId: row.attempt_id, ...row.fields_json === null ? {} : { usage: JSON.parse(row.fields_json) as NormalizedUsage } }))
  }
}
