/**
 * Passive observer on the documented `llm/stream` waterfall.
 *
 * It never edits GenerateOptions and always forwards the original chunks. The
 * assembled options are compared in provider-neutral form: this can expose
 * where a request changed, but cannot prove that a provider adapter emitted
 * the same JSON bytes. Those attempts remain `options-*`, not `extend`.
 */
import { randomUUID } from 'node:crypto'
import {
  compareRequestShapes,
  projectRequestOptions,
  sha256Hex,
  shapeOfRequestOptions,
  type ObservedRequestHead,
  type PrefixCacheLedger,
  type RawUsageLike,
  type RequestShape,
} from '../core/prefix-cache.ts'

export interface ObservedGenerateOptions {
  readonly sessionId?: string
  readonly purpose?: string
  readonly provider?: string
  readonly model?: string
  readonly system?: unknown
  readonly tools?: unknown
  readonly toolHistory?: unknown
  readonly reasoningEffort?: unknown
  readonly maxTokens?: unknown
  readonly temperature?: unknown
  readonly stop?: unknown
  readonly messages: readonly unknown[]
  readonly signal?: unknown
}

export interface ObservedChunk {
  readonly type: string
  readonly usage?: RawUsageLike
  readonly reason?: { readonly kind?: string } | string
}

export interface ObservationSink {
  attempt(input: Parameters<PrefixCacheLedger['recordAttempt']>[0]): void
  usage(attemptId: string, raw: RawUsageLike, meta: { at: number; attribution: 'exact' }): void
  finish(attemptId: string, outcome: string, at: number): void
  transition(input: Parameters<PrefixCacheLedger['transition']>[0]): void
  /** Optional cross-restart continuity; only content-free shapes are persisted. */
  loadHead?(sessionId: string, purpose: string): ObservedRequestHead | undefined
  saveHead?(sessionId: string, purpose: string, head: ObservedRequestHead, at: number): void
}

interface PreviousRequest {
  readonly attemptId: string
  readonly shape: RequestShape
  readonly sha256: string
}

/**
 * Wrap the downstream stream without reordering or buffering its chunks.
 * Telemetry errors are swallowed individually; provider chunks and failures
 * pass through unchanged. Calls without a session identity are not recorded.
 */
export function observeLlmStream<T extends ObservedChunk>(
  options: ObservedGenerateOptions,
  next: () => AsyncIterable<T>,
  sink: ObservationSink,
  now: () => number = Date.now,
): AsyncIterable<T> {
  return (async function* () {
    const sessionId = typeof options.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : undefined
    if (sessionId === undefined) {
      yield* next()
      return
    }
    const purpose = options.purpose ?? 'conversation'
    const key = `${sessionId}\u0000${purpose}`
    let previous = previousByChannel.get(key)
    if (previous === undefined) {
      try { previous = sink.loadHead?.(sessionId, purpose) } catch { /* corrupted/unavailable head = unverifiable, never a guessed match */ }
    }
    const projection = projectRequestOptions(options)
    const fingerprint = sha256Hex([projection.stable, ...projection.messages].join('\n'))
    const shape = shapeOfRequestOptions(projection)
    const comparison = previous === undefined ? undefined : compareRequestShapes(previous.shape, shape)
    const attemptId = `llm:${randomUUID()}`
    const startedAt = now()
    const safe = (operation: () => void): void => {
      try { operation() } catch { /* observational only: never disturb the model stream */ }
    }
    safe(() => sink.attempt({
      attemptId, sessionId, purpose, startedAt,
      ...options.provider === undefined ? {} : { provider: options.provider },
      ...options.model === undefined ? {} : { model: options.model },
      prefixSha256: fingerprint,
      ...previous === undefined ? {} : { previousAttemptId: previous.attemptId, previousPrefixSha256: previous.sha256 },
      ...comparison === undefined ? {
        relation: 'unverifiable' as const, reason: 'observer-no-previous',
      } : {
        relation: comparison.relation,
        reason: comparison.firstDifference === undefined ? 'assembled-options-only' : `changed:${comparison.firstDifference}`,
        commonPrefixBytes: comparison.commonBytes,
        stableBytes: comparison.stableBytes,
        tailBytes: Math.max(0, comparison.currentBytes - comparison.commonBytes),
      },
    }))
    previousByChannel.delete(key)
    const current: PreviousRequest = { attemptId, shape, sha256: fingerprint }
    previousByChannel.set(key, current)
    safe(() => sink.saveHead?.(sessionId, purpose, current, startedAt))
    if (previousByChannel.size > 1024) {
      const oldest = previousByChannel.keys().next().value
      if (oldest !== undefined) previousByChannel.delete(oldest)
    }

    let outcome = 'stream-not-started'
    let usageSeen = false
    try {
      const stream = next()
      for await (const chunk of stream) {
        if (chunk.type === 'usage' && chunk.usage !== undefined && !usageSeen) {
          usageSeen = true
          safe(() => sink.usage(attemptId, chunk.usage as RawUsageLike, { at: now(), attribution: 'exact' }))
        } else if (chunk.type === 'finish') {
          outcome = typeof chunk.reason === 'string'
            ? chunk.reason
            : chunk.reason?.kind ?? 'finished'
          if (chunk.reason !== undefined && outcome !== 'stop' && outcome !== 'tool-calls' && outcome !== 'length') {
            safe(() => sink.transition({ sessionId, attemptId, kind: 'attempt.finished', reason: outcome, at: now() }))
          }
        }
        yield chunk
      }
      if (outcome === 'stream-not-started') outcome = 'stream-ended-without-finish'
    } catch (error) {
      outcome = `thrown:${error instanceof Error ? error.name : 'non-error'}`
      safe(() => sink.transition({ sessionId, attemptId, kind: 'attempt.stream-error', reason: outcome, at: now() }))
      throw error
    } finally {
      safe(() => sink.finish(attemptId, outcome, now()))
    }
  })()
}

const previousByChannel = new Map<string, PreviousRequest>()

/** Test-only reset for module-local comparison state. */
export function resetObservedRequests(): void {
  previousByChannel.clear()
}

/** Bind a ledger as the passive sink; no method here changes provider input. */
export function ledgerObserverSink(ledger: PrefixCacheLedger): ObservationSink {
  return {
    attempt: input => ledger.recordAttempt(input),
    usage: (attemptId, raw, meta) => { ledger.recordUsage(attemptId, raw, meta) },
    finish: (attemptId, outcome, at) => { ledger.finishAttempt(attemptId, outcome, at) },
    transition: input => { ledger.transition(input) },
    loadHead: (sessionId, purpose) => ledger.loadObserverHead(sessionId, purpose),
    saveHead: (sessionId, purpose, head, at) => { ledger.saveObserverHead(sessionId, purpose, head, at) },
  }
}
