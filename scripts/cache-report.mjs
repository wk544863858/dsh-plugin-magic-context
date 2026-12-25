#!/usr/bin/env node
/**
 * Read-only prefix-cache and functional-cost ledger report.
 * Usage: node scripts/cache-report.mjs [--db PATH] [--session ID] [--days N] [--json]
 * An open attempt without a usage sample yet is `pending` and may settle later.
 * A finished attempt without complete usage is permanently `unknown`. Neither
 * pending nor unknown enters token-rate arithmetic or counts as a cache miss.
 */
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const argv = process.argv.slice(2)
function arg(name) { const at = argv.indexOf(`--${name}`); return at === -1 ? undefined : argv[at + 1] }
if (argv.includes('--help')) {
  console.log('node scripts/cache-report.mjs [--db PATH] [--session ID] [--days N] [--json]')
  process.exit(0)
}
const dbPath = resolve(arg('db') ?? join(homedir(), '.local', 'share', 'cortexkit', 'magic-context-dsh-poc', 'dsh-magic-context.db'))
if (!existsSync(dbPath)) { console.log(`Ledger not found: ${dbPath}`); process.exit(0) }
const days = arg('days') === undefined ? undefined : Number(arg('days'))
if (days !== undefined && (!Number.isFinite(days) || days <= 0)) { console.error('--days must be a positive number'); process.exit(2) }
const sessionId = arg('session')
const db = new DatabaseSync(dbPath, { readOnly: true })
try {
  const version = Number(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value ?? 0)
  if (version < 11) { console.log(`Schema v${version} has no prefix-cache ledger; requires v11+.`); process.exit(0) }
  const filt = (timeColumn, alias = '') => {
    const prefix = alias === '' ? '' : `${alias}.`
    const clauses = []
    const params = []
    if (sessionId !== undefined) { clauses.push(`${prefix}session_id=?`); params.push(sessionId) }
    if (days !== undefined) { clauses.push(`${prefix}${timeColumn}>=?`); params.push(Date.now() - days * 86_400_000) }
    return { where: clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`, params }
  }
  const rows = (sql, ...values) => db.prepare(sql).all(...values)

  const usageFilter = filt('started_at', 'a')
  // Aggregate every purpose. Conversation is the primary series; auxiliary
  // calls (Historian compaction, review) spend real tokens too and must stay
  // visible, separately, rather than being filtered out of the usage table.
  const usageWhere = usageFilter.where
  const usage = rows(`SELECT a.purpose,
      COUNT(*) AS attempts,
      SUM(CASE WHEN s.attempt_id IS NULL THEN 1 ELSE 0 END) AS no_usage_row,
      SUM(CASE WHEN s.attempt_id IS NULL AND a.outcome='started' AND a.completed_at IS NULL THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN s.attempt_id IS NULL AND NOT (a.outcome='started' AND a.completed_at IS NULL) THEN 1 ELSE 0 END) AS unknown_no_usage,
      SUM(CASE WHEN s.attempt_id IS NOT NULL AND (s.input_tokens IS NULL OR s.cache_read_tokens IS NULL) THEN 1 ELSE 0 END) AS unknown_breakdown,
      SUM(CASE WHEN s.input_tokens IS NOT NULL AND s.cache_read_tokens IS NOT NULL THEN 1 ELSE 0 END) AS observed,
      COALESCE(SUM(CASE WHEN s.input_tokens IS NOT NULL AND s.cache_read_tokens IS NOT NULL THEN s.input_tokens END),0) AS uncached_input,
      COALESCE(SUM(CASE WHEN s.input_tokens IS NOT NULL AND s.cache_read_tokens IS NOT NULL THEN s.cache_read_tokens END),0) AS cache_read,
      COALESCE(SUM(CASE WHEN s.input_tokens IS NOT NULL AND s.cache_read_tokens IS NOT NULL THEN COALESCE(s.cache_write_tokens,0) END),0) AS cache_write,
      COALESCE(SUM(CASE WHEN s.input_tokens IS NOT NULL AND s.cache_read_tokens IS NOT NULL THEN COALESCE(s.output_tokens,0) END),0) AS output
    FROM cache_attempts a LEFT JOIN cache_usage_samples s ON s.attempt_id=a.attempt_id${usageWhere} GROUP BY a.purpose ORDER BY a.purpose`, ...usageFilter.params)
  for (const row of usage) {
    const prompt = row.uncached_input + row.cache_read + row.cache_write
    row.weighted_cache_read_rate = prompt > 0 ? Number((row.cache_read / prompt).toFixed(6)) : null
    row.purpose = String(row.purpose)
    // Pending attempts may still produce a sample; only finished attempts with
    // missing telemetry are permanently unknown. Both stay out of the rate.
    row.pending = Number(row.pending ?? 0)
    row.unknown_no_usage = Number(row.unknown_no_usage ?? 0)
    row.unknown_breakdown = Number(row.unknown_breakdown ?? 0)
    row.unknown = row.unknown_no_usage + row.unknown_breakdown
  }
  const attemptsFilter = filt('started_at')
  const relations = rows(`SELECT purpose,relation,reason,COUNT(*) AS attempts FROM cache_attempts${attemptsFilter.where} GROUP BY purpose,relation,reason ORDER BY attempts DESC`, ...attemptsFilter.params)
  const transitionsFilter = filt('at')
  const transitions = rows(`SELECT kind,reason,COUNT(*) AS count FROM cache_transitions${transitionsFilter.where} GROUP BY kind,reason ORDER BY count DESC`, ...transitionsFilter.params)
  const policyFilter = filt('decided_at')
  const policies = rows(`SELECT category,choice,reason,urgent,COUNT(*) AS decisions FROM policy_events${policyFilter.where} GROUP BY category,choice,reason,urgent ORDER BY decisions DESC`, ...policyFilter.params)
  const outcomesFilter = filt('recorded_at')
  const outcomes = rows(`SELECT source,arm,outcome,COUNT(*) AS samples,AVG(score) AS mean_score FROM outcome_labels${outcomesFilter.where} GROUP BY source,arm,outcome ORDER BY samples DESC`, ...outcomesFilter.params)
  const shadowFilter = filt('at')
  const shadow = rows(`SELECT COUNT(*) AS samples,
      ROUND(AVG(actual_total_estimate),1) AS avg_actual_estimate,
      ROUND(AVG(compressed_counterfactual_tokens),1) AS avg_compressed_estimate,
      ROUND(AVG(frozen_overhead_tokens),1) AS avg_frozen_overhead,
      ROUND(MAX(frozen_overhead_tokens),1) AS max_frozen_overhead,
      ROUND(AVG(duplicate_overlay_tokens),1) AS avg_duplicate_overlay
    FROM shadow_cost_samples${shadowFilter.where}`, ...shadowFilter.params)
  const exposureFilter = filt('at')
  const exposure = rows(`SELECT COUNT(*) AS samples, COALESCE(MAX(max_lag_ms),0) AS max_lag_ms, COALESCE(MAX(pending_revisions),0) AS max_pending,
      COALESCE(SUM(CASE WHEN stale_keys_json NOT IN ('[]','null') THEN 1 ELSE 0 END),0) AS requests_with_stale_keys,
      COALESCE(SUM(CASE WHEN retired_visible_json NOT IN ('[]','null') THEN 1 ELSE 0 END),0) AS requests_with_retired_visible
    FROM policy_exposures${exposureFilter.where}`, ...exposureFilter.params)
  // Counterfactual overlay plans emitted by the pure shadow tracker on real
  // recall observations. Never delivery evidence: no baseline byte was changed.
  const shadowProjectionFilter = filt('at')
  const shadowProjectionRows = rows(`SELECT session_id,epoch,reason,at,data_json FROM cache_transitions
    WHERE kind='shadow.projection'${shadowProjectionFilter.where === '' ? '' : ` AND ${shadowProjectionFilter.where.replace(/^ WHERE /, '')}`}
    ORDER BY at,id`, ...shadowProjectionFilter.params)
  const shadowProjection = {
    seed: 0, append: 0, rebase: 0, budgetRebases: 0, hardRebases: 0,
    orderedChanges: 0, hardChanges: 0,
    estimatedOverlayTokens: 0, maxOverlayTokens: 0, withinBudgetPlans: 0, overBudgetPlans: 0,
    // New rows compare the accumulated tail with the budget and plan a rebase
    // when it is crossed. Older rows only recorded the single-batch flag and
    // are counted as-is (legacySingleBatchRows), never reclassified as passed.
    maxTailEstTokens: 0, cumulativeTailRows: 0, legacySingleBatchRows: 0, plans: [],
  }
  for (const row of shadowProjectionRows) {
    if (row.reason === 'seed' || row.reason === 'append' || row.reason === 'rebase') shadowProjection[row.reason] += 1
    let data = {}
    try { data = JSON.parse(String(row.data_json)) } catch { /* malformed telemetry stays counted, not trusted */ }
    const changes = Number(data.changes ?? 0)
    const hardChanges = Number(data.hardChanges ?? 0)
    const tailEstTokens = typeof data.tailEstTokens === 'number' && Number.isFinite(data.tailEstTokens) ? data.tailEstTokens : null
    const trigger = typeof data.trigger === 'string' ? data.trigger : null
    shadowProjection.orderedChanges += Math.max(0, changes - hardChanges)
    shadowProjection.hardChanges += hardChanges
    if (row.reason === 'append') {
      const tokens = Number(data.estTokens ?? 0)
      shadowProjection.estimatedOverlayTokens += tokens
      shadowProjection.maxOverlayTokens = Math.max(shadowProjection.maxOverlayTokens, tokens)
      if (data.withinBudget === true) shadowProjection.withinBudgetPlans += 1
      else shadowProjection.overBudgetPlans += 1
      if (tailEstTokens === null) shadowProjection.legacySingleBatchRows += 1
      else {
        shadowProjection.cumulativeTailRows += 1
        shadowProjection.maxTailEstTokens = Math.max(shadowProjection.maxTailEstTokens, tailEstTokens)
      }
    } else if (row.reason === 'rebase') {
      if (trigger === 'overlay-budget') shadowProjection.budgetRebases += 1
      else if (trigger === 'hard-invalidation' || hardChanges > 0) shadowProjection.hardRebases += 1
      if (tailEstTokens === null) shadowProjection.legacySingleBatchRows += 1
      else {
        shadowProjection.cumulativeTailRows += 1
        shadowProjection.maxTailEstTokens = Math.max(shadowProjection.maxTailEstTokens, tailEstTokens)
      }
    }
    shadowProjection.plans.push({
      sessionId: row.session_id, at: Number(row.at), kind: row.reason, epoch: row.epoch, observed: data.observed ?? null,
      changes, hardChanges, trigger, tailEstTokens, batchEstTokens: data.batchEstTokens ?? null,
      estOverlayTokens: data.estTokens ?? null, withinBudget: data.withinBudget ?? null,
    })
  }
  shadowProjection.plans = shadowProjection.plans.slice(-20)
  // Attribute real usage to the most recent recorded baseline write in the
  // SAME session. This is timing-based association, not proof that the write
  // caused every uncached token (provider expiry/route effects may contribute).
  const baselineWrites = rows(`SELECT session_id,decided_at,choice,reason FROM policy_events${policyFilter.where === '' ? ' WHERE' : `${policyFilter.where} AND`} category='baseline-refresh' AND choice IN ('hard','soft') ORDER BY decided_at, rowid`, ...policyFilter.params)
    .map(row => ({ sessionId: String(row.session_id), at: Number(row.decided_at), choice: String(row.choice), reason: String(row.reason) }))
  const writesBySession = new Map()
  for (const write of baselineWrites) {
    const writeIndex = (writesBySession.get(write.sessionId) ?? 0) + 1
    writesBySession.set(write.sessionId, writeIndex)
    write.writeIndex = writeIndex
  }
  // A HMR remount writes a new boot row while the host PID stays the same.
  // Attribute usage and baseline writes to the most recent adapter mount
  // (boot row at or before the event), never to a host PID alone.
  const mountRows = rows(`SELECT id,at,
      json_extract(data,'$.adapter.version') AS adapter_version,
      json_extract(data,'$.adapter.pid') AS host_pid,
      json_extract(data,'$.adapter.platform') AS platform,
      json_extract(data,'$.adapter.architecture') AS architecture,
      json_extract(data,'$.adapter.runtime.node') AS node_version,
      json_extract(data,'$.adapter.runtime.electron') AS electron_version
    FROM journal WHERE kind='boot' AND summary LIKE 'adapter booted%' ORDER BY at,id`)
  const adapterMounts = mountRows.map((row, index) => ({
    mountIndex: index + 1, bootJournalId: Number(row.id), bootAt: Number(row.at),
    adapterVersion: row.adapter_version ?? null,
    hostPid: row.host_pid === null || row.host_pid === undefined ? null : Number(row.host_pid),
    platform: row.platform ?? null, architecture: row.architecture ?? null,
    runtime: { node: row.node_version ?? null, electron: row.electron_version ?? null },
  }))
  const mountAt = time => {
    let found
    for (const mount of adapterMounts) {
      if (mount.bootAt > time) break
      found = mount
    }
    return found
  }
  const emptyUsageCounters = () => ({
    attempts: 0, observed: 0, pending: 0, no_usage_row: 0, unknown_no_usage: 0, unknown_breakdown: 0, unknown: 0,
    uncached_input: 0, cache_read: 0, cache_write: 0, output: 0,
  })
  const mountGroups = new Map(adapterMounts.map(mount => [mount, {
    ...mount, ...emptyUsageCounters(), baselineWrites: { hard: 0, soft: 0 },
  }]))
  for (const write of baselineWrites) {
    const group = mountGroups.get(mountAt(write.at))
    if (group !== undefined) group.baselineWrites[write.choice] += 1
  }
  const conversationAttempts = rows(`SELECT a.session_id,a.attempt_id,a.started_at,a.outcome,a.completed_at,
      s.attempt_id AS usage_attempt_id,s.input_tokens,s.cache_read_tokens,s.cache_write_tokens,s.output_tokens
    FROM cache_attempts a LEFT JOIN cache_usage_samples s ON s.attempt_id=a.attempt_id${usageFilter.where === '' ? ' WHERE' : `${usageFilter.where} AND`}
      a.purpose='conversation'
    ORDER BY a.started_at`, ...usageFilter.params)
  const conversationRows = conversationAttempts.filter(row => row.input_tokens !== null && row.cache_read_tokens !== null)
  const usageBeforeFirstMount = emptyUsageCounters()
  for (const row of conversationAttempts) {
    const group = mountGroups.get(mountAt(Number(row.started_at))) ?? usageBeforeFirstMount
    group.attempts += 1
    if (row.usage_attempt_id === null || row.usage_attempt_id === undefined) {
      group.no_usage_row += 1
      if (row.outcome === 'started' && row.completed_at === null) group.pending += 1
      else { group.unknown_no_usage += 1; group.unknown += 1 }
      continue
    }
    if (row.input_tokens === null || row.cache_read_tokens === null) {
      group.unknown_breakdown += 1
      group.unknown += 1
      continue
    }
    group.observed += 1
    group.uncached_input += Number(row.input_tokens)
    group.cache_read += Number(row.cache_read_tokens)
    group.cache_write += Number(row.cache_write_tokens ?? 0)
    group.output += Number(row.output_tokens ?? 0)
  }
  const usageByAdapterMount = [...mountGroups.values()].map(({ runtime, ...group }) => {
    const prompt = group.uncached_input + group.cache_read + group.cache_write
    return { ...group, runtime, weighted_cache_read_rate: prompt > 0 ? Number((group.cache_read / prompt).toFixed(6)) : null }
  })
  const phaseGroups = new Map()
  const ordinalBySession = new Map()
  for (const row of conversationRows) {
    const sid = String(row.session_id)
    let preceding
    for (const write of baselineWrites) {
      if (write.sessionId === sid && write.at <= Number(row.started_at) && (preceding === undefined || write.at >= preceding.at)) preceding = write
    }
    let ordinal
    let writeIndex = null
    if (preceding === undefined) ordinal = 'no-recorded-baseline-write'
    else {
      const state = ordinalBySession.get(sid)
      const next = state?.write === preceding ? state.count + 1 : 1
      ordinalBySession.set(sid, { write: preceding, count: next })
      ordinal = next <= 3 ? `after-${preceding.choice}#${next}` : `after-${preceding.choice}#later`
      writeIndex = preceding.writeIndex
      if (next === 1) preceding.firstMainAttempt = { at: Number(row.started_at), elapsedMs: Number(row.started_at) - preceding.at, uncachedInput: Number(row.input_tokens), cacheRead: Number(row.cache_read_tokens) }
    }
    // A phase is scoped to one session and one baseline write. Sharing only
    // choice/reason/ordinal merged unrelated sessions and successive writes.
    const key = `${sid}|${writeIndex ?? 'none'}|${ordinal}`
    const group = phaseGroups.get(key) ?? { sessionId: sid, baselineWriteIndex: writeIndex, precedingBaselineChoice: preceding?.choice ?? null, reason: preceding?.reason ?? null, phase: ordinal, attempts: 0, uncached_input: 0, cache_read: 0, cache_write: 0, output: 0 }
    group.attempts += 1
    group.uncached_input += Number(row.input_tokens)
    group.cache_read += Number(row.cache_read_tokens)
    group.cache_write += Number(row.cache_write_tokens ?? 0)
    group.output += Number(row.output_tokens ?? 0)
    phaseGroups.set(key, group)
  }
  const usageByBaselinePhase = [...phaseGroups.values()].map(group => {
    const prompt = group.uncached_input + group.cache_read + group.cache_write
    return { ...group, weighted_cache_read_rate: prompt > 0 ? Number((group.cache_read / prompt).toFixed(6)) : null }
  })
  const baselineWriteTiming = baselineWrites.map(({ sessionId: sid, firstMainAttempt, ...write }) => ({
    sessionId: sid, ...write, firstMainAttemptAfterMs: firstMainAttempt?.elapsedMs ?? null,
    firstMainUncachedInput: firstMainAttempt?.uncachedInput ?? null,
    firstMainCacheRead: firstMainAttempt?.cacheRead ?? null,
  }))
  const report = {
    dbPath, schemaVersion: version,
    conversationUsage: usage.find(row => row.purpose === 'conversation')
      ?? { purpose: 'conversation', ...emptyUsageCounters(), weighted_cache_read_rate: null },
    auxiliaryUsage: usage.filter(row => row.purpose !== 'conversation'),
    relations, transitions, policyDecisions: policies, outcomes, shadowCost: shadow[0], exposure: exposure[0],
    usageByBaselinePhase, baselineWriteTiming, usageByAdapterMount, usageBeforeFirstMount, shadowProjection,
  }
  if (argv.includes('--json')) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(`Prefix-cache ledger v${version}: ${dbPath}`)
    console.log('Conversation cache usage (observed tokens only; unknown stays unknown):')
    console.log(JSON.stringify(report.conversationUsage, null, 2))
    if (report.auxiliaryUsage.length > 0) {
      console.log('\nAuxiliary model calls (separate from conversation cache):')
      console.log(JSON.stringify(report.auxiliaryUsage, null, 2))
    }
    if (report.usageByBaselinePhase.length > 0) {
      console.log('\nConversation usage by position after the last recorded baseline write (association, not sole cause):')
      console.log(JSON.stringify(report.usageByBaselinePhase, null, 2))
      console.log('\nRecorded baseline writes and the first following conversation call:')
      console.log(JSON.stringify(report.baselineWriteTiming, null, 2))
    }
    if (report.usageByAdapterMount.length > 0) {
      console.log('\nConversation usage and baseline writes by adapter mount (boot-ordered, temporal attribution):')
      console.log(JSON.stringify(report.usageByAdapterMount, null, 2))
      if (report.usageBeforeFirstMount.attempts > 0) console.log('Conversation usage before the first recorded adapter boot:', JSON.stringify(report.usageBeforeFirstMount))
    }
    if (shadowProjectionRows.length > 0) {
      console.log('\nShadow projection plans over real recall (counterfactual only, never sent):')
      console.log(JSON.stringify(report.shadowProjection, null, 2))
    }
    for (const [title, value] of [['Assembled-options relations (not provider-byte proof)', relations], ['Transitions', transitions], ['Policy decisions', policies], ['Functional outcomes', outcomes], ['Shadow context costs (estimates)', shadow[0]], ['Exposure and pending changes', exposure[0]]]) {
      console.log(`\n${title}:`)
      console.log(JSON.stringify(value, null, 2))
    }
  }
} catch (error) {
  console.log(`Ledger not readable yet: ${error.message}`)
  process.exitCode = 1
} finally { db.close() }
