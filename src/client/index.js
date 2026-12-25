/**
 * Magic Context — the adapter's browser half.
 *
 * This file is plain JavaScript on purpose. The official client build preset
 * (`@deepseek-ai/dsh-client-tsdown`) is not published (npm E404), so the bundle
 * is hand-written in the shape that preset emits: a `__ModuleLoader__.load`
 * registration whose factory returns the Cordis plugin object. `scripts/copy-client.mjs`
 * copies this file verbatim to `lib/client.js`; there is no compile step, so the
 * served artifact and this source are byte-identical by construction.
 *
 * The half contributes three surfaces, all of which degrade to nothing when the
 * deployment does not offer their seat or data:
 *
 *  0. The `magic-context` locale namespace. Every string the two surfaces below
 *     render goes through a typed dictionary (`ctx.locale.register`), and each
 *     registration declares `locale: LOCALE_NS` so the slot renderer hands the
 *     component the framework `t` seat — the panel follows General → Language
 *     with no reload. See the Localization section.
 *
 *  1. `shell.overlay` — a telemetry badge/pill. It follows the Host half's
 *     `/mc-telemetry/events` SSE stream (falling back to one
 *     `/mc-telemetry/summary` read) and renders adapter state plus the most
 *     recent journal events. Collapsed it is a small pill; clicking it opens the
 *     detail panel — a dialog portaled to the document body and placed with CSS
 *     anchor positioning, the same mechanism as the shell's own composer
 *     statistics dialogs. The overlay layer is click-through, so the pill opts
 *     back into pointer events itself. Nothing here is a credential or a message
 *     body: only the trimmed telemetry the Host route already exposes.
 *
 *  2. The Plugins page settings card for the row's `magic-context-dsh` settings
 *     namespace (`ctx.configForms`). It writes through the shared settings form,
 *     i.e. `remote.settings.mutate` → config editor → the profile's
 *     `cordis.patch.yml` override row. This half never touches a file.
 *
 * Only modules from the shell's static module table are required (`react`,
 * `@deepseek-ai/dsh-client-ui-primitives`); every other collaborator arrives as
 * a Cordis service (`slots`, `configForms`).
 */

window.__ModuleLoader__.load({
  /**
   * The registered id must equal `name` in package.json. The harness keys the
   * boot-graph row, the `/plugins/??<id>/client.js&rev=…` URL, and the
   * "loaded without registering <id>" check that gates module materialization
   * all by the package name — not by the Loader row id (`magic-context-dsh`),
   * which is only the settings namespace.
   */
  id: 'dsh-plugin-magic-context',
  factory: (require) => {
    const React = require('react')
    const { useEffect, useId, useRef, useState } = React
    const el = React.createElement

    /* ------------------------------------------------------------------ *
     * Contracts
     * ------------------------------------------------------------------ */

    /** Loader row id of the Host half; also the settings namespace. */
    const CFG_NS = 'magic-context-dsh'
    /** Package name; the `plugins.row.config` key is `<package name>#<row id>`. */
    const PKG_NAME = 'dsh-plugin-magic-context'
    const ROW_CONFIG_KEY = PKG_NAME + '#' + CFG_NS
    /** Host telemetry routes (loopback only, no auth — telemetry only). */
    const SUMMARY_URL = '/mc-telemetry/summary'
    const EVENTS_URL = '/mc-telemetry/events'

    /**
     * Scope a telemetry URL to one Session.
     *
     * The badge sits in a session-scoped seat, so it asks the Host for that
     * Session's rows (`?session=`), which is what makes the counts and the
     * project identity belong to the work in front of the user rather than to
     * every project on the machine. Without an id — an older shell, or a seat
     * that hands the plugin no id — the request keeps the Host's original
     * whole-store view.
     */
    function telemetryUrl(base, sessionId) {
      return typeof sessionId === 'string' && sessionId !== ''
        ? base + '?session=' + encodeURIComponent(sessionId)
        : base
    }

    /** `git:a81f6372` — enough of a project identity to tell projects apart. */
    function shortIdentity(identity) {
      if (typeof identity !== 'string' || identity === '') return undefined
      const separator = identity.indexOf(':')
      if (separator === -1 || identity.length <= separator + 9) return identity
      return identity.slice(0, separator + 1) + identity.slice(separator + 1, separator + 9)
    }
    /** How many recent events the expanded panel keeps (records + noise alike). */
    const MAX_RECENT = 48
    /** How often the open panel re-reads `/mc-telemetry/summary` for its header counters. */
    const HEALTH_REFRESH_MS = 60_000
    /**
     * How long an `error` row keeps the pill red.
     *
     * The pill answers "is anything wrong NOW", so it must not ride a cumulative
     * counter: `errorsSinceBoot` spans the whole process lifetime, and a long-lived
     * process (measured: 21.5 h of uptime) stayed red all day on provider-side
     * stream failures the adapter had already classified and retried. 15 minutes
     * exceeds the 300 s stream idle timeout, so a run that is genuinely failing
     * still shows red while it retries.
     */
    const ERROR_RECENT_MS = 15 * 60_000
    /**
     * The composer's DOCK row — the "status bar" beneath the input line.
     *
     * The composer is two rows: the input line (left `+` / permission / `input.left`
     * and right `input.right` / model selector) and the dock row
     * (`InputBar`'s `data-composer-dock`), which already carries the session
     * statistics: `ui-chat` registers an activity pill (order 0) and the Token
     * usage pill (order 1) here, and the context meter follows the slot. That is
     * where the user expects project telemetry, so we append at order 2.
     *
     * `list` + `session` scope: the seat hands us the current `sessionId`, which
     * is what scopes our telemetry requests to this conversation.
     */
    const STATUS_SEAT = 'conversation.composer.dock'
    /** Position after the activity (0) and usage (1) pills, before the context meter. */
    const STATUS_SEAT_ORDER = 2
    /** The overlay only appears when the status seat is still absent after this long (an older shell). */
    const OVERLAY_FALLBACK_MS = 1_500

    /**
     * `@deepseek-ai/dsh-client-ui-primitives` is one of the shell's platform
     * modules. The require is guarded so a deployment whose module table lacks
     * it still materializes this bundle and keeps the telemetry badge; the
     * settings card falls back to plain controls.
     */
    let ui = {}
    try {
      ui = require('@deepseek-ai/dsh-client-ui-primitives') || {}
    } catch (error) {
      ui = {}
    }
    const SettingsForm = typeof ui.SettingsForm === 'function' ? ui.SettingsForm : undefined
    const SettingsValueField = typeof ui.SettingsValueField === 'function' ? ui.SettingsValueField : undefined
    const Switch = typeof ui.Switch === 'function' ? ui.Switch : undefined
    /** The official dark tooltip bubble (side top, 200ms delay) — same skin as the context meter's. */
    const Tooltip = typeof ui.Tooltip === 'function' ? ui.Tooltip : undefined

    /**
     * `createPortal` from the shell's platform `react-dom` module (same static
     * table that provides `react`). The dialog needs it: the docked composer
     * keeps its own compositor layer, which makes it the containing block for
     * fixed-position descendants, so a fixed panel rendered inside the dock
     * slot would be positioned against the composer box instead of the viewport.
     * The shell's own stat dialogs portal to the body for exactly this reason.
     */
    let createPortal
    try {
      const reactDom = require('react-dom')
      createPortal = reactDom !== null && typeof reactDom === 'object' && typeof reactDom.createPortal === 'function'
        ? reactDom.createPortal
        : undefined
    } catch (error) {
      /* `react-dom` missing from the module table — the dialog then renders inline */
      createPortal = undefined
    }

    /* ------------------------------------------------------------------ *
     * The editable settings surface
     * ------------------------------------------------------------------ */

    /**
     * The two route pins are PAIRS: a pin is active only when both halves are
     * non-empty (the same rule on the host side — `maintenance-wiring.ts` for
     * the verify lane, `liveRoute` for the generation lane), so the card stages
     * and saves each pair as one unit.
     */
    const ROUTES = [
      {
        id: 'maintenance',
        providerPath: ['maintenance', 'verifyProvider'],
        modelPath: ['maintenance', 'verifyModel'],
      },
      {
        id: 'historian',
        providerPath: ['historian', 'provider'],
        modelPath: ['historian', 'model'],
      },
    ]

    /**
     * The writes for one pin pair: both halves set → both written; either half
     * empty → BOTH cleared ("Auto" = follow the session route). Pure, so the
     * node-side spec can pin the pair semantics without React.
     */
    function routePairOps(providerText, modelText, providerPath, modelPath) {
      if (providerText === '' || modelText === '') {
        return [
          { op: 'unset', path: providerPath.slice() },
          { op: 'unset', path: modelPath.slice() },
        ]
      }
      return [
        { op: 'set', path: providerPath.slice(), value: providerText },
        { op: 'set', path: modelPath.slice(), value: modelText },
      ]
    }

    /**
     * One leaf the card edits.
     *
     * `path` is the path inside the settings namespace section (`policy` is a
     * nested object in the Host `Config`), and the Host writes it as
     * `{ op: 'set', path: ['policy', 'executeThreshold'], value }` — the shared
     * `ConfigForm` accepts nested paths even though the convenience
     * `SettingsFormModel` only models flat fields, which is why this card owns
     * its own small staging model.
     */
    const FIELDS = [
      {
        path: ['policy', 'executeThreshold'], kind: 'number', label: 'Execute threshold (%)',
        hint: 'Adoption percentage at which the execute band opens (0-100).',
      },
      {
        path: ['policy', 'forceThreshold'], kind: 'number', label: 'Force threshold (%)',
        hint: 'Adoption percentage at which reclaim becomes unconditional (0-100).',
      },
      {
        path: ['policy', 'assumedContextWindow'], kind: 'number', label: 'Assumed window (tokens)',
        hint: 'Window used for scheduling when the routed model discloses none.',
      },
      {
        path: ['policy', 'ttlMs'], kind: 'number', label: 'Reclaim TTL (ms)',
        hint: 'How long a reclaimed compartment stays reversible.',
      },
      {
        path: ['policy', 'protectedToolResults'], kind: 'number', label: 'Protected tool results',
        hint: 'Newest tool results the policy never reclaims.',
      },
      {
        path: ['policy', 'historianMinNodes'], kind: 'number', label: 'Historian minimum nodes',
        hint: 'Assistant/tool nodes required before the historian runs.',
      },
      {
        path: ['policy', 'historianMaxTokens'], kind: 'number', label: 'Historian max tokens',
        hint: 'Generation cap for one historian call; anything below 8192 is raised to 8192.',
      },
      {
        path: ['policy', 'historianMaxTokensCeiling'], kind: 'number', label: 'Historian retry ceiling',
        hint: 'Ceiling the historian may escalate to after a token-cap truncation (doubles per attempt).',
      },
      {
        path: ['policy', 'historianTimeoutMs'], kind: 'number', label: 'Historian timeout (ms)',
        hint: 'Wall-clock budget for one historian run; a spent budget journals a failed run.',
      },
      {
        path: ['policy', 'baselineTokens'], kind: 'number', label: 'Baseline tokens',
        hint: 'Token budget reserved for the m[0]/m[1] baseline.',
      },
      {
        path: ['policy', 'memoryBudgetTokens'], kind: 'number', label: 'Memory budget tokens',
        hint: 'Token budget the recalled-memory block may spend.',
      },
      {
        path: ['policy', 'memoryLimit'], kind: 'number', label: 'Memory row limit',
        hint: 'Maximum shared memory rows recalled per pass.',
      },
      {
        path: ['journal', 'retentionDays'], kind: 'number', label: 'Journal retention (days)',
        hint: 'How long journal rows are kept. Re-prunes once the value changes (minimum 1 day).',
      },
      { path: ['historianEnabled'], kind: 'boolean', label: 'Historian enabled', hint: 'Run the out-of-band historian.' },
      {
        path: ['registerCompactionEngine'], kind: 'boolean', label: 'Register compaction engine',
        hint: 'Register the adapter as the compaction engine seam. Mounts or unmounts on the next agent step — disable the host compaction row first.',
      },
      {
        path: ROUTES[0].providerPath, kind: 'route-provider', routeId: 'maintenance', label: 'Verify provider',
        hint: 'Provider for the maintenance verify lane. “Auto” leaves the pin off and follows the session route.',
      },
      {
        path: ROUTES[0].modelPath, kind: 'route-model', routeId: 'maintenance', label: 'Verify model',
        hint: 'Model for the maintenance verify lane. Set both provider and model to pin; “Auto” follows the session route.',
      },
      {
        path: ROUTES[1].providerPath, kind: 'route-provider', routeId: 'historian', label: 'Historian provider',
        hint: 'Provider for the historian and /compact summaries. “Auto” follows the session route (recommended).',
      },
      {
        path: ROUTES[1].modelPath, kind: 'route-model', routeId: 'historian', label: 'Historian model',
        hint: 'Model for the historian and /compact summaries. Set both halves to pin; “Auto” follows the session route.',
      },
      {
        path: ['journal', 'enabled'], kind: 'boolean', label: 'Journal enabled',
        hint: 'Record adapter activity. Turning off applies immediately; turning on from an off start needs an app restart.',
      },
      {
        path: ['journal', 'mirror'], kind: 'boolean', label: 'Journal text mirror',
        hint: 'Also write the one-line activity mirror file. Applies to entries written after the change.',
      },
    ]

    /** Copy the shared settings form frame renders. */
    const FORM_LABELS = {
      unavailable: 'Magic Context settings are not served by this deployment.',
      readOnly: 'This deployment stores settings read-only.',
      saveFailed: 'The Host did not accept the save; the values below are unsaved.',
      save: 'Save',
      saving: 'Saving…',
    }

    /** Read a value along a path inside a nested plain object. */
    function readPath(root, path) {
      let current = root
      for (let index = 0; index < path.length; index += 1) {
        if (current === null || typeof current !== 'object') return undefined
        current = current[path[index]]
      }
      return current
    }

    /** Whether the raw user layer carries an entry at this exact path. */
    function hasPath(root, path) {
      let current = root
      for (let index = 0; index < path.length; index += 1) {
        if (current === null || typeof current !== 'object') return false
        if (index === path.length - 1) return Object.prototype.hasOwnProperty.call(current, path[index])
        current = current[path[index]]
      }
      return false
    }

    /** Render a number field's stored value as draft text (empty when absent). */
    function formatNumber(value) {
      return typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
    }

    /** Render a text field's stored value as draft text (empty when absent). */
    function formatText(value) {
      return typeof value === 'string' ? value : ''
    }

    /**
     * Convert draft text into the write the field stages.
     * @returns `{ kind: 'clear' }`, `{ kind: 'set', value }`, or `undefined` for
     *   text this field does not accept (which blocks the save).
     */
    function parseNumberText(text) {
      const trimmed = String(text).trim()
      if (trimmed === '') return { kind: 'clear' }
      const parsed = Number(trimmed)
      return Number.isFinite(parsed) ? { kind: 'set', value: parsed } : undefined
    }

    /** Coerce a stored/undefined value to a checkbox state. */
    function asBool(value) {
      return value === true
    }

    /** The path key a draft is staged under. */
    function fieldKey(path) {
      return path.join('.')
    }

    /**
     * Age past which opening the settings card revalidates the model directory.
     * Long enough that reopening the card a few times costs nothing, short enough
     * that a provider edit made while the card was closed is never compared
     * against a directory from another day.
     */
    const MODEL_CATALOG_MAX_AGE_MS = 60_000

    /**
     * One shared read of the host model catalog (`remote.session.modelCatalog()`) —
     * the provider/model directory the composer's model picker renders from.
     * The card reads it so the maintenance verify pin can be PICKED from the
     * models the profile actually configured instead of typed from memory.
     *
     * Read-only and optional: a deployment whose client shell exposes no
     * catalog (or no `remote.session` namespace) leaves the card on plain text
     * inputs. Shape: `{ status, groups: [{ id, models: [{ id, name }] }], error }`.
     */
    function createModelCatalog() {
      const listeners = new Set()
      let state = { status: 'idle', groups: [], error: null }
      let remoteCtx
      let inflight
      /** When the current directory was last read successfully. */
      let loadedAt = 0

      const emit = () => {
        for (const listener of listeners) {
          try {
            listener()
          } catch (error) {
            /* a subscriber must never break the card */
          }
        }
      }
      const set = (next) => {
        state = next
        emit()
      }

      const load = () => {
        if (remoteCtx === undefined
          || remoteCtx.remote === undefined
          || remoteCtx.remote.session === undefined
          || typeof remoteCtx.remote.session.modelCatalog !== 'function') {
          return Promise.resolve()
        }
        if (inflight !== undefined) return inflight
        if (state.status === 'ready') return Promise.resolve()
        set({ status: 'loading', groups: state.groups, error: null })
        inflight = Promise.resolve(remoteCtx.remote.session.modelCatalog()).then(
          (response) => {
            if (response === null || typeof response !== 'object' || response.ok !== true) {
              const detail = response !== null && typeof response === 'object' && response.error !== undefined
                && typeof response.error === 'object' && typeof response.error.message === 'string'
                ? response.error.message
                : 'model catalog unavailable'
              set({ status: 'error', groups: [], error: detail })
              return
            }
            const groups = []
            for (const group of response.value.groups ?? []) {
              if (group === null || typeof group !== 'object') continue
              if (typeof group.id !== 'string' || group.id === '') continue
              const models = []
              for (const model of group.models ?? []) {
                if (model === null || typeof model !== 'object') continue
                if (typeof model.id !== 'string' || model.id === '') continue
                models.push({
                  id: model.id,
                  name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
                })
              }
              groups.push({ id: group.id, models })
            }
            loadedAt = Date.now()
            set({ status: 'ready', groups, error: null })
          },
          (error) => {
            set({ status: 'error', groups: [], error: error instanceof Error ? error.message : String(error) })
          },
        ).finally(() => {
          inflight = undefined
        })
        return inflight
      }

      const refresh = () => {
        if (state.status === 'ready') set({ status: 'idle', groups: state.groups, error: null })
        load()
      }

      /**
       * Reload a directory older than `maxAgeMs` (and load one that was never
       * read). The `llm/models-updated` event covers live provider edits, but a
       * card that merely opens after an event it missed — or one whose event was
       * raced by a remount — would otherwise keep comparing against a stale
       * directory and surface a false "(not in catalog)" on a valid pin. One
       * cheap RPC per card open is worth never showing that lie.
       * @param maxAgeMs - age past which the cached directory is re-read.
       * @returns completion of the read in flight or started here.
       */
      const ensureFresh = (maxAgeMs = MODEL_CATALOG_MAX_AGE_MS) => {
        if (state.status !== 'ready') return load()
        if (Date.now() - loadedAt <= maxAgeMs) return Promise.resolve()
        return refresh()
      }

      return {
        /** Bind the client context that can reach `remote.session`. */
        attach(context) {
          remoteCtx = context
          if (context.remote === undefined
            || typeof context.remote.$on !== 'function'
            || context.remote.session === undefined) {
            return
          }
          context.effect(() => {
            const disposers = [
              context.remote.$on('llm/models-updated', () => refresh()),
              context.on('connection/reset', () => refresh()),
            ]
            return () => {
              for (const dispose of disposers) dispose()
            }
          }, 'magic-context: model catalog')
          load()
        },
        getSnapshot: () => state,
        ensureFresh,
        subscribe(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        load,
      }
    }

    /**
     * Subscribe one card to the catalog; re-reads a stale directory when the
     * card mounts so an edit made while it was closed cannot leave the route
     * selects comparing against yesterday's providers.
     */
    function useModelCatalog(catalog) {
      const [state, setState] = useState(catalog.getSnapshot())
      useEffect(() => {
        setState(catalog.getSnapshot())
        const off = catalog.subscribe(() => setState(catalog.getSnapshot()))
        catalog.ensureFresh()
        return off
      }, [catalog])
      return state
    }

    /**
     * Build the Plugins page card bound to the shared configuration form of the
     * `magic-context-dsh` namespace.
     *
     * Staging mirrors the official cards: nothing is written until Save, and a
     * save posts every staged edit as one revision-fenced mutation. The
     * `SettingsFormModel` is not reused because it addresses only flat section
     * fields, while every interesting magic-context threshold lives under
     * `policy`/`journal`.
     *
     * @param scope - the `ConfigForm` for the namespace (`ctx.configForms.get`).
     * @param catalog - the shared model catalog (see {@link createModelCatalog});
     *   absent data falls back to plain text for the verify pin.
     * @returns the React component the two configuration seats register.
     */
    function makeCard(scope, catalog) {
      return function MagicContextCard(props) {
        const [, setRevision] = useState(0)
        const drafts = useRef(new Map())
        const [saving, setSaving] = useState(false)
        const [failed, setFailed] = useState(false)
        const catalogState = useModelCatalog(catalog)

        useEffect(() => scope.subscribe(() => setRevision((value) => value + 1)), [scope])

        const snapshot = scope.getSnapshot()
        const staged = drafts.current

        // The summary view is the one-liner the Plugins page shows in its list
        // (and as a row's description fallback); it must render without the form.
        if (props.view === 'summary') {
          const execute = formatNumber(readPath(snapshot.value, ['policy', 'executeThreshold']))
          const force = formatNumber(readPath(snapshot.value, ['policy', 'forceThreshold']))
          const historian = asBool(readPath(snapshot.value, ['historianEnabled']))
          if (snapshot.status !== 'ready') return 'Magic Context adapter settings'
          const pinnedRoutes = ROUTES.flatMap((route) => {
            const provider = formatText(readPath(snapshot.value, route.providerPath))
            const model = formatText(readPath(snapshot.value, route.modelPath))
            if (provider === '' || model === '') return []
            return [' · ' + (route.id === 'maintenance' ? 'verify ' : 'gen ') + provider + '/' + model]
          })
          return 'execute ' + (execute || '—') + '% · force ' + (force || '—') + '% · historian '
            + (historian ? 'on' : 'off') + pinnedRoutes.join('')
        }

        /** Stage one field's draft and re-render. */
        const stage = (key, draft) => {
          staged.set(key, draft)
          setFailed(false)
          setRevision((value) => value + 1)
        }
        /** Drop every draft. */
        const discard = () => {
          if (staged.size === 0 && !failed) return
          staged.clear()
          setFailed(false)
          setRevision((value) => value + 1)
        }

        /** The current view of one field: draft, effective value, override mark. */
        const view = (spec) => {
          const key = fieldKey(spec.path)
          const draft = staged.get(key)
          const sectionValue = readPath(snapshot.value, spec.path)
          const baseValue = readPath(snapshot.base, spec.path)
          const stored = hasPath(snapshot.user, spec.path)
          if (spec.kind === 'boolean') {
            const value = draft === undefined
              ? asBool(sectionValue)
              : (draft.clear ? asBool(baseValue) : draft.bool === true)
            return {
              value,
              overridden: draft === undefined ? stored : (draft.clear ? false : value !== asBool(baseValue)),
            }
          }
          if (spec.kind === 'number') {
            const text = draft === undefined
              ? formatNumber(sectionValue)
              : (draft.clear ? formatNumber(baseValue) : draft.text)
            const write = draft === undefined || draft.clear ? undefined : parseNumberText(draft.text)
            return {
              text,
              invalid: draft !== undefined && !draft.clear && write === undefined,
              overridden: draft === undefined ? stored : (draft.clear ? false : write !== undefined),
            }
          }
          // Text leaves (the verify pin): a non-number value is never invalid.
          const text = draft === undefined
            ? formatText(sectionValue)
            : (draft.clear ? formatText(baseValue) : draft.text)
          return {
            text,
            invalid: false,
            overridden: draft === undefined ? stored : (draft.clear ? false : text !== formatText(baseValue)),
          }
        }

        /**
         * The route pins, resolved once per render. Each pin is a PAIR (both
         * halves non-empty — the host rule), so the card treats it as one unit:
         * one save writes or clears the pair, and a provider switch drops a
         * model that does not belong to the new provider.
         */
        const routes = ROUTES.map((route) => {
          const providerSpec = FIELDS.find((spec) => spec.routeId === route.id && spec.kind === 'route-provider')
          const modelSpec = FIELDS.find((spec) => spec.routeId === route.id && spec.kind === 'route-model')
          return {
            ...route,
            providerSpec,
            modelSpec,
            providerText: view(providerSpec).text,
            modelText: view(modelSpec).text,
          }
        })
        const routeOf = (spec) => routes.find((route) => route.id === spec.routeId)
        const catalogReady = catalogState.status === 'ready' && catalogState.groups.length > 0
        const catalogGroups = catalogReady ? catalogState.groups : []
        /** Models the catalog advertises for one provider. */
        const modelsOf = (providerId) => {
          if (providerId === '') return []
          const group = catalogGroups.find((candidate) => candidate.id === providerId)
          return group === undefined ? [] : group.models
        }

        /** Stage one side of a pin; a provider switch drops a stale model. */
        const stageRoute = (spec, value) => {
          const route = routeOf(spec)
          const textValue = value === undefined || value === null ? '' : String(value)
          stage(fieldKey(spec.path), textValue === '' ? { clear: true } : { clear: false, text: textValue })
          if (spec.kind !== 'route-provider') return
          // Only a catalog-backed switch knows the new provider's models; the
          // text fallback (no catalog) must never wipe a hand-typed model.
          if (!catalogReady) return
          const currentModel = view(route.modelSpec).text
          if (currentModel !== '' && !modelsOf(textValue).some((model) => model.id === currentModel)) {
            stage(fieldKey(route.modelSpec.path), { clear: true })
          }
        }

        /**
         * One route field: a catalog-backed select when the host serves the
         * model directory, plain text otherwise (the manual fallback).
         */
        const renderRouteField = (spec, state, usePrimitives) => {
          const route = routeOf(spec)
          const id = 'mc-field-' + fieldKey(spec.path)
          const isProvider = spec.kind === 'route-provider'
          const providerText = route.providerText
          const currentText = isProvider ? providerText : route.modelText
          const disabled = !shell.writable || (!isProvider && catalogReady && providerText === '')
          if (catalogReady) {
            const options = []
            if (isProvider) {
              options.push({ value: '', label: 'Auto — follow the session route' })
              for (const group of catalogGroups) options.push({ value: group.id, label: group.id })
            } else {
              options.push({
                value: '',
                label: providerText === ''
                  ? 'Auto — pick a provider first'
                  : 'Auto — follow the session route',
              })
              for (const model of modelsOf(providerText)) {
                options.push({
                  value: model.id,
                  label: model.name === model.id ? model.id : model.name + ' (' + model.id + ')',
                })
              }
            }
            if (currentText !== '' && !options.some((option) => option.value === currentText)) {
              options.push({ value: currentText, label: currentText + ' (not in catalog)' })
            }
            return el('div', { key: id, style: { display: 'grid', gap: 4, margin: '8px 0' } }, [
              el('span', { key: 'label', style: { fontSize: 12 } }, spec.label),
              el('select', {
                key: 'select',
                id,
                value: currentText,
                disabled,
                onChange: (event) => stageRoute(spec, event.target.value),
                style: {
                  width: '100%',
                  maxWidth: 520,
                  boxSizing: 'border-box',
                  height: 32,
                  padding: '0 8px',
                  borderRadius: 'var(--dsw-radius-sm, 6px)',
                  border: '1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,.35))',
                  background: 'var(--dsw-alias-bg-layer-3, transparent)',
                  color: 'var(--dsw-alias-label-primary, inherit)',
                  font: 'inherit',
                  fontSize: 12.5,
                },
              }, options.map((option) => el('option', { key: option.value, value: option.value }, option.label))),
              el('span', { key: 'hint', style: { fontSize: 11, opacity: 0.6 } }, spec.hint),
            ])
          }
          if (usePrimitives && SettingsValueField !== undefined) {
            return el(SettingsValueField, {
              key: id,
              id,
              label: spec.label,
              hint: spec.hint,
              numeric: false,
              text: state.text,
              overridden: state.overridden,
              invalid: false,
              overriddenLabel: 'Modified',
              resetLabel: 'Reset',
              invalidLabel: 'Invalid',
              disabled: !shell.writable,
              onEdit: (text) => stageRoute(spec, text),
              onReset: () => stage(fieldKey(spec.path), { clear: true }),
            })
          }
          return el('div', { key: id, style: { margin: '8px 0' } }, [
            el('span', { key: 'label', style: { display: 'block', fontSize: 12 } }, spec.label),
            el('input', {
              key: 'input',
              id,
              type: 'text',
              value: state.text,
              placeholder: isProvider ? 'provider id' : 'model id',
              disabled: !shell.writable,
              onChange: (event) => stageRoute(spec, event.target.value),
            }),
            el('span', { key: 'hint', style: { display: 'block', fontSize: 11, opacity: 0.6 } }, spec.hint),
          ])
        }

        /**
         * The mutations a save would post, in field order. `blocked` is true when
         * a staged draft is not a value its field accepts (save refuses rather
         * than dropping the edit).
         */
        const plan = () => {
          const ops = []
          let blocked = false
          for (const spec of FIELDS) {
            // The route pairs are coupled and planned below.
            if (spec.kind === 'route-provider' || spec.kind === 'route-model') continue
            const draft = staged.get(fieldKey(spec.path))
            if (draft === undefined) continue
            if (draft.clear) {
              ops.push({ op: 'unset', path: spec.path.slice() })
              continue
            }
            if (spec.kind === 'boolean') {
              ops.push({ op: 'set', path: spec.path.slice(), value: draft.bool === true })
              continue
            }
            const write = parseNumberText(draft.text)
            if (write === undefined) {
              blocked = true
              continue
            }
            if (write.kind === 'clear') ops.push({ op: 'unset', path: spec.path.slice() })
            else ops.push({ op: 'set', path: spec.path.slice(), value: write.value })
          }
          for (const route of routes) {
            const providerStaged = staged.get(fieldKey(route.providerPath))
            const modelStaged = staged.get(fieldKey(route.modelPath))
            if (providerStaged === undefined && modelStaged === undefined) continue
            // The final text of one side: draft → base → empty ("Auto").
            const finalText = (path) => {
              const draft = staged.get(fieldKey(path))
              if (draft === undefined) return formatText(readPath(snapshot.value, path)).trim()
              if (draft.clear) return ''
              return String(draft.text ?? '').trim()
            }
            // "Auto" (or a half-filled pin, which the host cannot activate) is
            // written as BOTH paths unset, so the profile stays unambiguous.
            ops.push(...routePairOps(
              finalText(route.providerPath),
              finalText(route.modelPath),
              route.providerPath,
              route.modelPath,
            ))
          }
          return { ops, blocked }
        }

        const save = () => {
          if (saving || !snapshot.writable || staged.size === 0) return
          const { ops, blocked } = plan()
          if (blocked || ops.length === 0) return
          setSaving(true)
          setFailed(false)
          Promise.resolve(scope.mutate(ops, snapshot.revision)).then((accepted) => {
            if (accepted) staged.clear()
            setSaving(false)
            setFailed(!accepted)
            setRevision((value) => value + 1)
          }, () => {
            setSaving(false)
            setFailed(true)
            setRevision((value) => value + 1)
          })
        }

        const shell = {
          available: snapshot.status === 'ready',
          writable: snapshot.writable === true,
          dirty: staged.size > 0,
          invalid: plan().blocked,
          saving,
          failed,
        }

        // Plain-control fallback for a module table without ui-primitives: the
        // same staging and the same writes, only the chrome differs.
        if (SettingsForm === undefined || SettingsValueField === undefined) {
          const rows = FIELDS.map((spec) => {
            const state = view(spec)
            const id = 'mc-field-' + fieldKey(spec.path)
            if (spec.kind === 'boolean') {
              return el('div', { key: id, style: { margin: '6px 0' } }, [
                el('input', {
                  key: 'input',
                  id,
                  type: 'checkbox',
                  checked: state.value,
                  disabled: !shell.writable,
                  onChange: (event) => stage(fieldKey(spec.path), { clear: false, bool: event.target.checked }),
                }),
                el('label', { key: 'label', htmlFor: id, style: { marginLeft: 6, fontSize: 12 } }, spec.label),
              ])
            }
            if (spec.kind === 'route-provider' || spec.kind === 'route-model') {
              return renderRouteField(spec, state, false)
            }
            return el('div', { key: id, style: { margin: '6px 0' } }, [
              el('label', { key: 'label', htmlFor: id, style: { display: 'block', fontSize: 12 } }, spec.label),
              el('input', {
                key: 'input',
                id,
                type: 'text',
                value: state.text,
                disabled: !shell.writable,
                onChange: (event) => stage(fieldKey(spec.path), { clear: false, text: event.target.value }),
              }),
            ])
          })
          return el('div', { style: { display: 'grid', gap: 4, maxWidth: 520 } }, [
            el('p', { key: 'unavailable', style: { margin: 0, fontSize: 12 } },
              shell.available ? '' : FORM_LABELS.unavailable),
            ...rows,
            el('button', {
              key: 'save', type: 'button', disabled: !shell.dirty || shell.invalid || shell.saving || !shell.writable,
              onClick: save,
            }, shell.saving ? FORM_LABELS.saving : FORM_LABELS.save),
            failed ? el('span', { key: 'failed', style: { color: 'var(--dsw-alias-label-error, #c33)', fontSize: 12 } },
              FORM_LABELS.saveFailed) : null,
          ])
        }

        const controls = FIELDS.map((spec) => {
          const state = view(spec)
          const id = 'mc-field-' + fieldKey(spec.path)
          if (spec.kind === 'boolean') {
            return el('div', { key: id, style: { display: 'flex', alignItems: 'center', gap: 8, margin: '8px 0' } }, [
              el('span', { key: 'label', style: { fontSize: 12 } }, spec.label),
              Switch !== undefined
                ? el(Switch, {
                  key: 'switch',
                  checked: state.value,
                  disabled: !shell.writable,
                  label: spec.label,
                  onChange: (next) => stage(fieldKey(spec.path), { clear: false, bool: next }),
                })
                : el('input', {
                  key: 'switch',
                  type: 'checkbox',
                  checked: state.value,
                  disabled: !shell.writable,
                  'aria-label': spec.label,
                  onChange: (event) => stage(fieldKey(spec.path), { clear: false, bool: event.target.checked }),
                }),
              state.overridden
                ? el('button', {
                  key: 'reset',
                  type: 'button',
                  disabled: !shell.writable,
                  onClick: () => stage(fieldKey(spec.path), { clear: true }),
                }, 'Reset')
                : null,
            ])
          }
          if (spec.kind === 'route-provider' || spec.kind === 'route-model') {
            return renderRouteField(spec, state, true)
          }
          return el(SettingsValueField, {
            key: id,
            id,
            label: spec.label,
            hint: spec.hint,
            numeric: true,
            text: state.text,
            overridden: state.overridden,
            invalid: state.invalid,
            overriddenLabel: 'Modified',
            resetLabel: 'Reset',
            invalidLabel: 'Not a number',
            disabled: !shell.writable,
            onEdit: (text) => stage(fieldKey(spec.path), { clear: false, text }),
            onReset: () => stage(fieldKey(spec.path), { clear: true }),
          })
        })

        return el(SettingsForm, {
          labels: FORM_LABELS,
          state: shell,
          onSave: save,
          onDiscard: discard,
        }, controls)
      }
    }

    /* ------------------------------------------------------------------ *
     * The telemetry badge
     * ------------------------------------------------------------------ */

    /**
     * The errors the badge counts as "now": `level === 'error'` journal rows inside
     * `ERROR_RECENT_MS`. Read off `recent` (newest-first, owned by the live frames)
     * rather than the summary, so the window closes on its own as frames arrive —
     * the timer in the component only covers a session that has gone quiet.
     */
    function countRecentErrors(recent, now) {
      if (!Array.isArray(recent)) return 0
      const cutoff = now - ERROR_RECENT_MS
      let count = 0
      for (const entry of recent) {
        if (entry !== null && typeof entry === 'object' && entry.level === 'error'
          && typeof entry.at === 'number' && entry.at >= cutoff) count += 1
      }
      return count
    }

    /** Trim the Host summary into what the badge renders. */
    function trimSummary(summary) {
      const adapter = summary && typeof summary.adapter === 'object' && summary.adapter !== null ? summary.adapter : {}
      const health = summary && typeof summary.health === 'object' && summary.health !== null ? summary.health : {}
      const project = summary && typeof summary.project === 'object' && summary.project !== null ? summary.project : {}
      const num = (value) => (typeof value === 'number' ? value : undefined)
      const obj = (value) => (value !== null && typeof value === 'object' ? value : undefined)
      return {
        scope: summary && summary.scope === 'session' ? 'session' : 'global',
        schemaVersion: adapter.schemaVersion,
        engine: typeof adapter.engine === 'string' ? adapter.engine : 'unknown',
        uptimeMs: adapter.uptimeMs,
        memory: adapter.memory,
        memoryWrite: adapter.memoryWrite,
        // The shipped Host half names this `toolsMode`; the contract sketch said
        // `tools`. Read both so neither revision renders an empty row.
        tools: adapter.tools === undefined ? adapter.toolsMode : adapter.tools,
        projectIdentity: shortIdentity(project.identity),
        projectMemories: num(project.memories),
        journalRows: health.journalRows,
        journalRowsAll: health.journalRowsAll,
        lastEventAt: health.lastEventAt,
        passes24h: health.passes24h,
        errorsSinceBoot: health.errorsSinceBoot,
        drops24h: health.drops24h,
        compartments24h: health.compartments24h,
        // The density pass: the numbers a user actually acts on.
        lastPressure: num(health.lastPressure),
        emergency24h: num(health.emergency24h),
        promote24h: num(health.promote24h),
        reclaimed24h: num(health.reclaimed24h),
        // Panel v3: absolute context size + the dreamer-slice KPIs.
        lastTokens: num(health.lastTokens),
        lastContextWindow: num(health.lastContextWindow),
        memoryStats: obj(health.memoryStats) === undefined ? undefined : {
          verified: num(health.memoryStats.verified),
          unverified: num(health.memoryStats.unverified),
        },
        maintenanceLast: obj(health.maintenanceLast) === undefined ? undefined : {
          at: num(health.maintenanceLast.at),
          expired: num(health.maintenanceLast.expired),
          verified: num(health.maintenanceLast.verified),
          updated: num(health.maintenanceLast.updated),
          archived: num(health.maintenanceLast.archived),
        },
      }
    }

    /** `HH:MM` for an epoch-millisecond stamp — the record row's stamp. */
    function timeShort(at) {
      const full = timeOf(at)
      return full === '' ? '' : full.slice(0, 5)
    }

    /** `125k` / `1.2M` / `912` — the ONE token-scale formatter: no bare
     * five-digit token numbers anywhere in the panel. */
    function compactTok(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return ''
      if (value >= 1_000_000) return (value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1).replace(/\.0$/, '') + 'M'
      if (value >= 1_000) return (value / 1_000).toFixed(value >= 100_000 ? 0 : 1).replace(/\.0$/, '') + 'k'
      return String(Math.round(value))
    }

    /** `1,234` — the ONE counting formatter: every 条/个/节点/次 figure gets
     * a thousands separator, never a bare long number. */
    function fmtInt(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return ''
      return Math.round(value).toLocaleString('en-US')
    }

    /** `HH:MM:SS` for an epoch-millisecond stamp, when it is one. */
    function timeOf(at) {
      if (typeof at !== 'number' || !Number.isFinite(at)) return ''
      try {
        return new Date(at).toLocaleTimeString()
      } catch (error) {
        return ''
      }
    }

    /* ------------------------------------------------------------------ *
     * Localization
     * ------------------------------------------------------------------ */

    /**
     * The locale namespace this half registers its dictionaries under.
     *
     * The shell's locale service (`@deepseek-ai/dsh-client-locale`) merges the
     * namespace into whatever language is active; a slot entry that declares
     * `locale: LOCALE_NS` receives the matching `t` seat as a prop, and every
     * outlet re-renders on a switch — the panel and the pill follow General →
     * Language with no reload. `ctx.locale.bind` returns a STABLE function that
     * resolves the active language on every call, so a `t` captured once in
     * `apply` (the slot label thunks) stays correct across switches.
     */
    const LOCALE_NS = 'magic-context'

    /**
     * The shipped dictionaries. Both locales must carry the same key set:
     * registration is runtime-only (this half is hand-written JS, so no
     * compiler checks the union) and a missing key renders as the key itself.
     * `__diagnostics.dictionaryKeys` exists so the key parity can be asserted
     * outside a browser.
     */
    const DICTIONARIES = {
      zh: {
        // Operation categories (the chips / row labels).
        'category.write': '写入记忆',
        'category.read': '加载记忆',
        'category.reclaim': '压缩上下文',
        'category.drop': '丢弃上下文',
        'category.maintain': '维护',
        'category.archive': '历史归档',
        'category.error': '失败',
        // Per-turn beats folded into one line.
        'noise.memoryRecall': '加载记忆',
        'noise.baselineRefresh': '基线刷新',
        // Record titles.
        'record.reclaimPass': '执行回收',
        'record.promotion': '记忆提升',
        'record.memoryWritten': '写入记忆',
        'record.memorySearch': '检索记忆',
        'record.compacted': '压缩上下文',
        'record.baselineHard': '基线重建 (HARD)',
        'record.emergencyDrop': '丢弃上下文',
        'record.wireRepaired': '线材修复',
        'record.dropLanded': '丢弃落地',
        'record.reduceQueued': '回收入队',
        'record.expandRestored': '恢复原文',
        'record.remountRecovery': '重挂载恢复',
        'record.historianFailed': '历史归档失败',
        'record.archived': '归档已存',
        'record.maintenance': '维护巡检',
        'record.failed': '执行失败',
        // Record details ({n} figures).
        'detail.added': '新增 {n}',
        'detail.staged': '入队 {n}',
        'detail.seenAgain': '去重命中 {n}',
        'detail.skipped': '跳过 {n}',
        'detail.verb.write': '写入',
        'detail.verb.update': '更新',
        'detail.verb.archive': '归档',
        'detail.verb.merge': '合并',
        'detail.verb.list': '检索',
        'detail.verb.get': '读取',
        'detail.verb.search': '检索',
        'detail.queued': '入队 {n}',
        'detail.refused': '被拒 {n}',
        'detail.restored': '恢复 {n}',
        'detail.hits': '命中 {n}',
        'detail.rejected': '被拒',
        'detail.replacedNodes': '替换 {n} 节点',
        'detail.nodes': '{n} 节点',
        'detail.reclaimed': '回收 {n} tok',
        'detail.droppedToolOutputs': '丢弃 {n} 条工具输出',
        'detail.wireSwept': '清除 {n} 条失配结果',
        'detail.toolOutputs': '{n} 条工具输出',
        'detail.backfilled': '补记中断的历史归档',
        'detail.ttlExpired': 'TTL 归档 {n}',
        'detail.verified': '验证 {n}',
        'detail.revised': '修订 {n}',
        'detail.nothingToDo': '无需处理',
        'detail.facts': 'facts {n}',
        // Panel status + pill tooltip.
        'status.ok': '正常',
        'status.connecting': '连接中',
        'status.unavailable': '不可用',
        'tip.unavailable': '遥测不可用',
        'tip.connecting': '连接中…',
        'tip.errors': '{n} 个近期错误',
        'tip.pressure': '上下文已用 {pressure}',
        'tip.pressureWithMemories': '上下文已用 {pressure} · 记忆 {memories} 条',
        'tip.live': 'Magic Context 运行中',
        // The single-letter ledger's hover names.
        'ledger.O': '占用（原生投影：下一次请求将看到多少）',
        'ledger.L': '压缩后账面（最近一次压缩后的 surface 量）',
        'ledger.M': '本项目记忆总数',
        'ledger.P': '24h 提升的记忆',
        'ledger.U': '待验证记忆',
        'ledger.T': '最近维护 tick',
        'ledger.K': 'TTL 到期归档',
        'ledger.V': '维护验证通过',
        'ledger.R': '维护修订',
        'ledger.E': '本进程错误',
        // Operation feed.
        'records.empty': '暂无操作记录',
        'records.noRoute': '此宿主未挂遥测路由',
        'records.folded': '{n} 次',
        'records.head': '最近操作',
        'records.count': '近 {n} 项',
        'records.foot': '悬停条目看详情 · /ctx-status 看全量',
        'records.beats': '节拍: {beats}',
        // Slot labels (ledger rows the shell projects).
        'title': 'Magic Context',
        'label.telemetry': 'Magic Context 遥测',
      },
      en: {
        'category.write': 'Memory written',
        'category.read': 'Memory loaded',
        'category.reclaim': 'Context reclaimed',
        'category.drop': 'Context dropped',
        'category.maintain': 'Maintenance',
        'category.archive': 'Archived',
        'category.error': 'Failed',
        'noise.memoryRecall': 'memories loaded',
        'noise.baselineRefresh': 'baseline refreshed',
        'record.reclaimPass': 'Reclaim pass',
        'record.promotion': 'Memory promotion',
        'record.memoryWritten': 'Memory written',
        'record.memorySearch': 'Memory search',
        'record.compacted': 'Context compacted',
        'record.baselineHard': 'Baseline rebuild (HARD)',
        'record.emergencyDrop': 'Emergency drop',
        'record.wireRepaired': 'Wire repair',
        'record.dropLanded': 'Drop landed',
        'record.reduceQueued': 'Reclaim queued',
        'record.expandRestored': 'Content restored',
        'record.remountRecovery': 'Remount recovery',
        'record.historianFailed': 'Historian failed',
        'record.archived': 'Compartment stored',
        'record.maintenance': 'Maintenance sweep',
        'record.failed': 'Operation failed',
        'detail.added': 'added {n}',
        'detail.staged': 'staged {n}',
        'detail.seenAgain': 'seen again {n}',
        'detail.skipped': 'skipped {n}',
        'detail.verb.write': 'write',
        'detail.verb.update': 'update',
        'detail.verb.archive': 'archive',
        'detail.verb.merge': 'merge',
        'detail.verb.list': 'list',
        'detail.verb.get': 'read',
        'detail.verb.search': 'search',
        'detail.queued': 'queued {n}',
        'detail.refused': 'refused {n}',
        'detail.restored': 'restored {n}',
        'detail.hits': '{n} hits',
        'detail.rejected': 'rejected',
        'detail.replacedNodes': 'replaced {n} nodes',
        'detail.nodes': '{n} nodes',
        'detail.reclaimed': 'reclaimed {n} tok',
        'detail.droppedToolOutputs': 'dropped {n} tool outputs',
        'detail.wireSwept': 'swept {n} stranded results',
        'detail.toolOutputs': '{n} tool outputs',
        'detail.backfilled': 'backfilled the interrupted archive',
        'detail.ttlExpired': 'TTL expired {n}',
        'detail.verified': 'verified {n}',
        'detail.revised': 'revised {n}',
        'detail.nothingToDo': 'nothing to do',
        'detail.facts': 'facts {n}',
        'status.ok': 'healthy',
        'status.connecting': 'connecting',
        'status.unavailable': 'unavailable',
        'tip.unavailable': 'Telemetry unavailable',
        'tip.connecting': 'Connecting…',
        'tip.errors': '{n} recent errors',
        'tip.pressure': '{pressure} of context used',
        'tip.pressureWithMemories': '{pressure} of context used · {memories} memories',
        'tip.live': 'Magic Context live',
        'ledger.O': 'Occupancy (native projection: what the next request sees)',
        'ledger.L': 'Post-compaction ledger (surface after the last compaction)',
        'ledger.M': 'Memories in this project',
        'ledger.P': 'Memories promoted in 24h',
        'ledger.U': 'Unverified memories',
        'ledger.T': 'Last maintenance tick',
        'ledger.K': 'TTL-expired archives',
        'ledger.V': 'Maintenance verifications passed',
        'ledger.R': 'Maintenance revisions',
        'ledger.E': 'Errors in this process',
        'records.empty': 'No operations recorded yet',
        'records.noRoute': 'This host exposes no telemetry route',
        'records.folded': '×{n}',
        'records.head': 'Recent operations',
        'records.count': 'last {n}',
        'records.foot': 'Hover a row for detail · /ctx-status for the full ledger',
        'records.beats': 'Beats: {beats}',
        'title': 'Magic Context',
        'label.telemetry': 'Magic Context telemetry',
      },
    }

    /**
     * A dictionary-backed translator in the same shape as the slot `t` seat:
     * `t(key, params)` interpolates `{name}` and falls back en → key. Used as
     * the default for the pure record functions, whose direct callers
     * (`__diagnostics`, the records-check script) read the shipped zh copy;
     * every rendered string goes through the framework `t` instead.
     */
    function dictionaryTranslator(locale) {
      const table = DICTIONARIES[locale] !== undefined ? DICTIONARIES[locale] : DICTIONARIES.en
      const fallback = DICTIONARIES.en
      return (key, params) => {
        const template = table[key] !== undefined ? table[key] : fallback[key] !== undefined ? fallback[key] : key
        if (params === undefined || params === null) return template
        return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
      }
    }

    /** The reference translator for callers that pass no `t`. */
    const REFERENCE_T = dictionaryTranslator('zh')

    /** Every key the dictionaries carry, for the parity check outside a browser. */
    function dictionaryKeys() {
      return {
        zh: Object.keys(DICTIONARIES.zh).sort(),
        en: Object.keys(DICTIONARIES.en).sort(),
      }
    }

    /* ------------------------------------------------------------------ *
     * Operation records (what the adapter just did, in the operator's words)
     * ------------------------------------------------------------------ */

    /**
     * The categories the panel groups operations into.
     *
     * The panel is the window onto the three things a reviewing operator cares
     * about — memories going in, memories coming out, and context being
     * reclaimed or dropped — so every journal kind that represents one of them
     * is mapped here. Process chatter (`pass` defers, boots, engine notices,
     * session-first-seen) is counted but never listed, otherwise 480 defer rows
     * bury the handful of real operations.
     */
    const RECORD_CATEGORIES = {
      write: { icon: '🧠', labelKey: 'category.write', tone: '#a371f7' },
      read: { icon: '🔎', labelKey: 'category.read', tone: '#2f81f7' },
      reclaim: { icon: '✂️', labelKey: 'category.reclaim', tone: '#22a06b' },
      drop: { icon: '🗑️', labelKey: 'category.drop', tone: '#d08700' },
      maintain: { icon: '🧰', labelKey: 'category.maintain', tone: '#8250df' },
      archive: { icon: '🧭', labelKey: 'category.archive', tone: '#8a8f98' },
      error: { icon: '⚠️', labelKey: 'category.error', tone: '#e5484d' },
    }
    /** Kinds that are process noise unless they carry a real operation. */
    // Telemetry-only kinds: real signals, but never operation rows — they
    // would flood the feed (context-pressure fires per distinct reading) or
    // read as raw English summaries under the archive fallback.
    const NOISE_KINDS = { pass: true, boot: true, 'session-first-seen': true, engine: true, 'context-pressure': true, 'memory-recall': true }
    /** How many records the panel lists (the stream keeps `MAX_RECENT`). */
    const MAX_RECORDS = 12

    function numberField(data, key) {
      if (data === null || typeof data !== 'object') return undefined
      const value = data[key]
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    }

    function arrayLength(data, key) {
      if (data === null || typeof data !== 'object') return undefined
      return Array.isArray(data[key]) ? data[key].length : undefined
    }

    /** `−70.7k tok`; '' when the Host sent no number. Same compact scale as
     * every other token figure in the panel — no thousands-separated bills. */
    function tokensOf(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return ''
      const sign = value < 0 ? '−' : ''
      return sign + compactTok(Math.abs(value)) + ' tok'
    }

    /** `135ms` / `9.7s`; '' when the Host sent no number. */
    function spanOf(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return ''
      return value < 1000 ? Math.round(value) + 'ms' : (value / 1000).toFixed(1) + 's'
    }

    function joinDetail(parts) {
      return parts.filter((part) => typeof part === 'string' && part !== '').join(' · ')
    }

    /**
     * One journal row → one record, or null for noise.
     *
     * `detail` reads numbers off the SSE payload; the snapshot strip carries no
     * `data`, so those rows fall back to the Host's one-line summary (rendered
     * by the caller) instead of losing their content entirely.
     *
     * `t` is the active translator (the slot `t` seat in the panel, the shipped
     * zh dictionary for `__diagnostics` callers that pass none), so every
     * string this returns is already in the reader's language.
     */
    function recordOf(event, t = REFERENCE_T) {
      if (event === null || typeof event !== 'object') return null
      const kind = typeof event.kind === 'string' ? event.kind : 'event'
      const data = event.data !== null && typeof event.data === 'object' ? event.data : undefined
      const level = typeof event.level === 'string' ? event.level : 'info'
      const at = typeof event.at === 'number' ? event.at : undefined
      const action = data !== undefined && typeof data.action === 'string' ? data.action : undefined
      const record = (category, key, params, detail) => ({
        category,
        text: t(key, params),
        detail: joinDetail(detail),
        at,
        summary: event.summary,
      })
      switch (kind) {
        case 'pass': {
          if (data === undefined || data.decision !== 'execute') return null
          // An execute pass that moved 0 tokens is a no-op: the real reclamation
          // is already reported by its `compartment-published`/`baseline` rows,
          // so listing it would bury them under "0 tok" lines.
          const delta = numberField(data, 'tokensDelta')
          if (delta === undefined || delta === 0) return null
          const passPressure = numberField(data, 'pressure')
          return record('reclaim', 'record.reclaimPass', undefined, [
            passPressure === undefined ? '' : Math.round(passPressure) + '%',
            tokensOf(delta),
          ])
        }
        case 'memory-promote': {
          const inserted = arrayLength(data, 'inserted')
          const seenAgain = arrayLength(data, 'seenAgain')
          const skipped = arrayLength(data, 'skipped')
          const staged = arrayLength(data, 'staged')
          const detail = [
            inserted === undefined ? '' : t('detail.added', { n: fmtInt(inserted) }),
            // A machine/org auto-stage row (`phase: auto-stage`) carries `staged`
            // instead of `inserted` — the candidate pool is filled, no project
            // row is written. Show the candidating count for it.
            staged === undefined ? '' : t('detail.staged', { n: fmtInt(staged) }),
          ]
          // The panel's promotion detail must always carry a real count
          // (mc-records-check asserts /新增 \d+/ on the rendered line).
          const count = detail.find((part) => /^\D*?\d+/.test(part))
          if (count !== undefined) {
            return record('write', 'record.promotion', undefined, [
              count,
              seenAgain ? t('detail.seenAgain', { n: fmtInt(seenAgain) }) : '',
              skipped ? t('detail.skipped', { n: fmtInt(skipped) }) : '',
            ])
          }
          return record('write', 'record.promotion', undefined, detail)
        }
        case 'tool-call': {
          // The reclamation lane first: ctx_reduce/ctx_expand rows carry `tool`
          // plus tag arrays and NO `action` (tool-bridge.ts:217,277), so the
          // action branches below dropped them entirely — the panel never showed
          // the agent's own drops or restores, the two operations it exists for.
          const tool = data !== undefined && typeof data.tool === 'string' ? data.tool : undefined
          if (tool === 'ctx_reduce') {
            const queued = arrayLength(data, 'queued')
            const refused = arrayLength(data, 'refused')
            return record('drop', 'record.reduceQueued', undefined, [
              queued === undefined ? '' : t('detail.queued', { n: fmtInt(queued) }),
              refused ? t('detail.refused', { n: fmtInt(refused) }) : '',
              spanOf(numberField(data, 'ms')),
            ])
          }
          if (tool === 'ctx_expand') {
            const restored = arrayLength(data, 'restored')
            const refused = arrayLength(data, 'refused')
            return record('archive', 'record.expandRestored', undefined, [
              restored === undefined ? '' : t('detail.restored', { n: fmtInt(restored) }),
              refused ? t('detail.refused', { n: fmtInt(refused) }) : '',
              spanOf(numberField(data, 'ms')),
            ])
          }
          const writeish = action === 'write' || action === 'update' || action === 'archive' || action === 'merge'
          // `search` is the agent's read lane (MC ctx_search's memory half) and
          // used to be dropped for not being list/get.
          const readish = action === 'list' || action === 'get' || action === 'search'
          if (!writeish && !readish) return null
          const hits = numberField(data, 'hits')
          return record(writeish ? 'write' : 'read', writeish ? 'record.memoryWritten' : 'record.memorySearch', undefined, [
            t('detail.verb.' + String(action)),
            readish && hits !== undefined ? t('detail.hits', { n: fmtInt(hits) }) : '',
            data !== undefined && data.ok === false ? t('detail.rejected') : '',
            spanOf(numberField(data, 'ms')),
          ])
        }
        case 'memory-recall': {
          // Every pass re-reports the same injection; the per-turn beat lives
          // in the beat line, not the record list.
          return null
        }
        case 'compartment-published': {
          const nodes = numberField(data, 'nodes')
          const reclaimed = numberField(data, 'estTokensReclaimed')
          return record('reclaim', 'record.compacted', undefined, [
            nodes === undefined ? '' : t('detail.replacedNodes', { n: fmtInt(nodes) }),
            reclaimed === undefined ? '' : t('detail.reclaimed', { n: compactTok(reclaimed) }),
          ])
        }
        case 'baseline': {
          // A SOFT refresh is the engine's per-execute heartbeat; only a HARD
          // rebuild (a priced cache bust) is worth a row.
          if (data === undefined || data.mode !== 'hard') return null
          const bytes = numberField(data, 'bytes')
          const est = numberField(data, 'estTokens')
          return record('reclaim', 'record.baselineHard', undefined, [
            bytes === undefined ? '' : compactTok(bytes) + ' B',
            est === undefined ? '' : compactTok(est) + ' tok',
          ])
        }
        case 'emergency-reclaim': {
          const dropped = numberField(data, 'dropped')
          return record('drop', 'record.emergencyDrop', undefined, [
            dropped === undefined ? '' : t('detail.droppedToolOutputs', { n: fmtInt(dropped) }),
            data !== undefined && typeof data.reason === 'string' ? data.reason : '',
          ])
        }
        case 'wire-repair': {
          // A wire defect means the adapter once broke pairing on the live
          // surface; the sweep is the fix, and the row is the receipt.
          const swept = numberField(data, 'swept')
          return record('maintain', 'record.wireRepaired', undefined, [
            swept === undefined ? '' : t('detail.wireSwept', { n: fmtInt(swept) }),
          ])
        }
        case 'drop-landed': {
          const count = numberField(data, 'count')
          const est = numberField(data, 'estTokens')
          return record('drop', 'record.dropLanded', undefined, [
            count === undefined ? '' : t('detail.toolOutputs', { n: fmtInt(count) }),
            est === undefined ? '' : t('detail.reclaimed', { n: compactTok(est) }),
          ])
        }
        case 'historian': {
          const phase = data === undefined || typeof data.phase !== 'string' ? '' : data.phase
          if (phase === 'failed') {
            // A remount-killed run is repaired host-side at the next mount —
            // it is bookkeeping, not an operation failure, so it reads as a
            // dim archive row instead of a red one.
            if (data !== undefined && data.kind === 'adapter-remount') {
              return record('maintain', 'record.remountRecovery', undefined, [t('detail.backfilled')])
            }
            const reason = typeof data.reason === 'string' ? data.reason : ''
            return record('error', 'record.historianFailed', undefined, [reason.slice(0, 42)])
          }
          if (phase !== 'stored') return null // start/done are the run's inner beat
          const facts = numberField(data, 'facts')
          const nodes = numberField(data, 'nodes')
          return record('archive', 'record.archived', undefined, [
            data !== undefined && typeof data.compartmentId === 'number' ? '§C' + String(data.compartmentId) + '§' : '',
            facts === undefined ? '' : t('detail.facts', { n: fmtInt(facts) }),
            nodes === undefined ? '' : t('detail.nodes', { n: fmtInt(nodes) }),
            spanOf(numberField(data, 'durationMs')),
          ])
        }
        case 'maintenance': {
          const parts = [
            numberField(data, 'expired') === undefined ? '' : t('detail.ttlExpired', { n: fmtInt(data.expired) }),
            numberField(data, 'verified') === undefined ? '' : t('detail.verified', { n: fmtInt(data.verified) }),
            numberField(data, 'updated') === undefined ? '' : t('detail.revised', { n: fmtInt(data.updated) }),
          ]
          if (parts.every((part) => part === '')) {
            return record('maintain', 'record.maintenance', undefined, [t('detail.nothingToDo')])
          }
          return record('maintain', 'record.maintenance', undefined, parts)
        }
        case 'session-notice':
          // The notice is the conversation's own inline row; mirroring it here
          // duplicates what the transcript already shows.
          return null
        default:
          if (level === 'error') return record('error', 'record.failed', undefined, [kind])
          return NOISE_KINDS[kind] === true ? null : record('archive', kind, undefined, [])
      }
    }

    /**
     * Newest-first records out of the raw stream, with adjacent repeats folded.
     *
     * The automatic m[0]/m[1] injection runs on every turn and reports the same
     * "m[0] 40 条 · m[1] +26 条" line each time; listing that forty times would
     * hide the operations that actually changed something. Consecutive identical
     * records therefore collapse into one with a `×N` count (the same way a
     * repeated tool call reads in a coding agent's transcript).
     */
    function recordsOf(events, t = REFERENCE_T) {
      const out = []
      for (const event of events) {
        const record = recordOf(event, t)
        if (record === null) continue
        const last = out.length === 0 ? undefined : out[out.length - 1]
        if (last !== undefined && last.category === record.category && last.text === record.text && last.detail === record.detail) {
          out[out.length - 1] = { ...last, count: last.count + 1 }
          continue
        }
        out.push({ ...record, count: 1 })
      }
      return out
    }

    /** `[{category, icon, label, labelKey, tone, count}]`, only for categories that occurred. */
    function recordCounts(records, t = REFERENCE_T) {
      const out = []
      for (const key of Object.keys(RECORD_CATEGORIES)) {
        let count = 0
        for (const record of records) if (record.category === key) count++
        const meta = RECORD_CATEGORIES[key]
        if (count > 0) out.push({ key, count, ...meta, label: t(meta.labelKey) })
      }
      return out
    }

    /** The per-turn beats worth one folded line: routine injections only. */
    function noiseLine(events, t = REFERENCE_T) {
      let recalled = 0
      let refreshed = 0
      for (const event of events) {
        if (event === null || typeof event !== 'object' || typeof event.kind !== 'string') continue
        if (event.kind === 'memory-recall') recalled += 1
        else if (event.kind === 'baseline' && !(event.data !== null && typeof event.data === 'object' && event.data.mode === 'hard')) refreshed += 1
      }
      return [
        recalled === 0 ? undefined : t('noise.memoryRecall') + ' ×' + recalled,
        refreshed === 0 ? undefined : t('noise.baselineRefresh') + ' ×' + refreshed,
      ].filter((line) => line !== undefined).join(' · ')
    }

    /* ------------------------------------------------------------------ *
     * Inline records in the conversation itself
     * ------------------------------------------------------------------ */

    // The per-Turn tail blocks and the live strip were removed (see `apply`):
    // their shared SSE plumbing (`subscribeLive`, the TURN_*/LIVE maps) went
    // with them. The record model below (`recordOf`/`recordsOf`/`recordCounts`/
    // `noiseLine`) stays — the pill's expanded panel still renders journal
    // rows with it.

    /* ------------------------------------------------------------------ *
     * Dialog placement — the shell's own mechanism
     * ------------------------------------------------------------------ */

    /**
     * The expanded panel is a dialog portaled to the document body and placed
     * with CSS anchor positioning — the mechanism the shell's composer
     * statistics dialogs use (`ui-chat` StatsPills/`useStatDialog`): the pill
     * wrapper carries a unique `anchor-name`, the portaled panel carries the
     * matching `position-anchor`, and the anchor insets open it above the pill
     * with their left edges aligned (the shell's stat dialogs open
     * left-aligned to their trigger), 8px apart, inside the layout viewport's
     * 12px frame insets.
     *
     * Placement lives in this injected stylesheet rather than inline styles
     * because `anchor()` insets are ordinary CSS, and the sheet doubles as the
     * no-anchor degrade: a browser without anchor positioning (or a
     * deployment whose module table lacks `react-dom`, which portals need)
     * keeps the same panel at the viewport corner above the dock.
     *
     * The surface skin mirrors the shell's `stat-dialog.module.css`: the
     * `MenuSurface` material tokens (`--dsw-specific-menu`, backdrop filter,
     * `--dsw-radius-lg`, the prominent elevation with its stroke color) and
     * the scrollbar tokens, each with the previous hand value as a fallback
     * for a shell that lacks the token.
     */
    const PANEL_STYLE_ID = 'magic-context-panel-styles'
    const PANEL_CSS = [
      '.mc-stat-panel{',
      'position:fixed;z-index:1100;box-sizing:border-box;margin:0;cursor:default;',
      'top:auto;left:auto;right:12px;bottom:44px;',
      'max-height:calc(100dvh - 56px);',
      'height:fit-content;min-height:0;',
      'overflow-x:hidden;overflow-y:auto;',
      '--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);',
      '--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);',
      '--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);',
      'width:352px;max-width:calc(100vw - 24px);',
      'padding:12px 14px 10px;',
      'border:0;',
      'border-radius:var(--dsw-radius-lg, 12px);',
      'background:var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1, rgba(24,24,27,.97)));',
      'backdrop-filter:var(--dsw-menu-backdrop-filter);',
      'box-shadow:var(--dsw-elevation-prominent, 0 12px 32px rgba(0,0,0,.22));',
      'color:var(--dsw-alias-label-primary, #e6e6e6);',
      'font:12px/1.55 -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;',
      '}',
      '@supports (anchor-name: --mc-anchor){',
      '.mc-stat-panel{',
      'position-area:none;',
      'top:max(12px, var(--dsh-frame-overlay-top, 12px));',
      'bottom:calc(anchor(top) + 8px);',
      'left:anchor(left);',
      'right:12px;',
      'max-height:calc(100dvh - 12px - max(12px, var(--dsh-frame-overlay-top, 12px)));',
      'align-self:end;',
      'justify-self:safe start;',
      '}',
      '}',
    ].join('')

    /**
     * The telemetry pill.
     *
     * It is rendered in whichever seat the plugin managed to take: the composer
     * status bar (`placement: 'statusbar'`, the intended home) or the
     * `shell.overlay` fallback (`placement: 'overlay'`) for a shell that never
     * declares the status seat. Collapsed it is one very short line — the
     * status bar already carries three statistics — and the hover title holds
     * the full summary. The expanded panel always renders above the pill.
     *
     * The Host route is optional: an absent route (404 on `EventSource`, or no
     * `EventSource` at all) makes the badge read `MC · —` and nothing else in
     * the UI is affected. The overlay layer is click-through, so both the pill
     * and the panel opt back into pointer events.
     */
    function TelemetryBadge(props) {
      const placement = props !== undefined && props.placement === 'statusbar' ? 'statusbar' : 'overlay'
      const sessionId = props !== undefined && typeof props.sessionId === 'string' && props.sessionId !== ''
        ? props.sessionId
        : undefined
      // The locale seat the shell injects for a `locale`-declaring entry. The
      // outlet re-renders on a switch, so this resolves to the new language
      // without any subscription of our own; the shipped zh copy is the
      // fallback for a shell that hands us none.
      const t = props !== undefined && typeof props.t === 'function' ? props.t : REFERENCE_T
      const eventsUrl = telemetryUrl(EVENTS_URL, sessionId)
      const summaryUrl = telemetryUrl(SUMMARY_URL, sessionId)
      const [state, setState] = useState({ status: 'connecting', summary: null, recent: [] })
      const [open, setOpen] = useState(false)
      const [hovered, setHovered] = useState(false)
      // The dialog's CSS anchor identity, shared by the pill wrapper (below)
      // and the portaled panel — the shell's `useStatDialog` pattern: a
      // `useId` sanitized into a custom-property name.
      const anchorName = '--mc-badge-' + useId().replace(/[^\w-]/g, '')
      // Computed here (not down with the other render-time values) because the decay
      // timer below has to know whether the badge is currently red.
      const recentErrors = countRecentErrors(state.recent, Date.now())
      const redNow = recentErrors > 0
      const [, setClock] = useState(0)
      // A quiet session emits no frames, so a red badge would never age out on its
      // own; while (and only while) it is red, re-render once a minute so the
      // window closes on time. Green costs nothing.
      useEffect(() => {
        if (!redNow) return undefined
        const timer = setInterval(() => { setClock((value) => value + 1) }, 60_000)
        return () => { clearInterval(timer) }
      }, [redNow])
      /** The one summary fetch: `ok → json`, anything else rejects. Lives at
       * component scope — both the SSE effect (probe) and the open-panel
       * effect (refresh) call it. */
      const fetchSummaryJson = () => Promise.resolve(fetch(summaryUrl, { headers: { accept: 'application/json' } })).then(
        (response) => (response !== undefined && response.ok ? response.json() : Promise.reject(new Error('unavailable'))),
      )

      useEffect(() => {
        let disposed = false
        let sawSnapshot = false

        const acceptSummary = (payload) => {
          if (disposed || payload === null || typeof payload !== 'object') return
          sawSnapshot = true
          const recent = Array.isArray(payload.recent) ? payload.recent.slice(-MAX_RECENT).reverse() : []
          setState({ status: 'ok', summary: payload, recent })
        }
        const acceptEvent = (event) => {
          if (disposed || event === null || typeof event !== 'object') return
          setState((previous) => {
            if (previous.status === 'unavailable') return previous
            return { status: 'ok', summary: previous.summary, recent: [event, ...previous.recent].slice(0, MAX_RECENT) }
          })
        }
        // One tolerant reader for both framings: the Host's named `snapshot` /
        // `journal` events, and a bare `data:` frame from an older revision.
        const acceptAny = (payload) => {
          if (payload === null || typeof payload !== 'object') return
          if (payload.adapter !== undefined || payload.health !== undefined) acceptSummary(payload)
          else if (payload.kind !== undefined || payload.summary !== undefined) acceptEvent(payload)
        }
        const parseFrame = (data, accept) => {
          try {
            accept(JSON.parse(data))
          } catch (error) {
            /* a malformed frame must not break the badge */
          }
        }
        const probe = () => {
          if (disposed || sawSnapshot || typeof fetch !== 'function') return
          fetchSummaryJson().then((payload) => {
            if (!disposed) acceptSummary(payload)
          }, () => {
            if (!disposed && !sawSnapshot) setState((previous) => (previous.summary !== null ? previous : { status: 'unavailable', summary: null, recent: [] }))
          })
        }

        if (typeof EventSource !== 'function') {
          probe()
        } else {
          let source
          try {
            source = new EventSource(eventsUrl)
          } catch (error) {
            source = undefined
          }
          if (source === undefined) {
            probe()
          } else {
            source.addEventListener('snapshot', (event) => parseFrame(event.data, acceptSummary))
            source.addEventListener('journal', (event) => parseFrame(event.data, acceptEvent))
            source.onmessage = (event) => parseFrame(event.data, acceptAny)
            source.onerror = () => {
              // The browser reconnects a dropped stream by itself; a route that
              // was never mounted settles as CLOSED and is probed once instead.
              if (source.readyState === 2 /* CLOSED */ && !sawSnapshot) probe()
            }
            return () => {
              disposed = true
              source.close()
            }
          }
        }
        return () => { disposed = true }
      }, [eventsUrl])

      // The stream's `snapshot` frame is read once, at connect, so the header
      // counters would grow stale for as long as the page stays open. Refresh
      // the summary while (and only while) the panel is open: immediately on
      // open, then every HEALTH_REFRESH_MS. `recent` stays owned by the live
      // frames, and a failed refresh keeps the last good header.
      useEffect(() => {
        if (!open) return undefined
        let disposed = false
        const refresh = () => {
          if (typeof fetch !== 'function') return
          fetchSummaryJson().then((payload) => {
            if (disposed || payload === null || typeof payload !== 'object') return
            setState((previous) => ({ status: 'ok', summary: payload, recent: previous.recent }))
          }, () => {
            /* the last good header stays on screen */
          })
        }
        refresh()
        const timer = setInterval(refresh, HEALTH_REFRESH_MS)
        return () => {
          disposed = true
          clearInterval(timer)
        }
      }, [open, summaryUrl])

      // The panel is a popover, so it closes the moment it stops being the thing
      // the user is looking at: a pointer press outside it, Escape, or the
      // window losing focus. Both surfaces carry `data-mc-surface` (the panel is
      // `position: fixed`, so hit-testing its box would be fragile).
      //
      // The extra capture-phase `click` mirrors the shell's `useStatDialog`:
      // keyboard activation of a sibling control fires click without
      // pointerdown, and the capture phase lets this dialog close before the
      // sibling's own dialog opens, so the two never stack.
      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          const target = event === null || event === undefined ? null : event.target
          const inside = target !== null && target !== undefined
            && typeof target.closest === 'function' && target.closest('[data-mc-surface]') !== null
          if (!inside) setOpen(false)
        }
        const onClick = (event) => {
          const target = event === null || event === undefined ? null : event.target
          const inside = target !== null && target !== undefined
            && typeof target.closest === 'function' && target.closest('[data-mc-surface]') !== null
          if (!inside) setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event !== null && event !== undefined && event.key === 'Escape') setOpen(false)
        }
        const onWindowBlur = () => setOpen(false)
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('click', onClick, true)
        document.addEventListener('keydown', onKeyDown, true)
        window.addEventListener('blur', onWindowBlur)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('click', onClick, true)
          document.removeEventListener('keydown', onKeyDown, true)
          window.removeEventListener('blur', onWindowBlur)
        }
      }, [open])

      const summary = state.summary
      const health = trimSummary(summary)
      // The pill answers "is anything wrong NOW": a RECENT error (`recentErrors`,
      // 15-minute window), not the cumulative `errorsSinceBoot` — that count in a
      // long-lived process kept the badge red for a whole day on provider-side
      // failures the adapter itself had already classified and retried. The
      // cumulative number is still what the panel's ledger `E` cell reports.
      const errorsSinceBoot = typeof health.errorsSinceBoot === 'number' ? health.errorsSinceBoot : 0
      const errors = recentErrors
      const passes = typeof health.passes24h === 'number' ? health.passes24h : 0
      // The one number that matters is the context pressure, not the pass
      // count (92% of passes are defers — noise). Tone follows it: green
      // below the execute band, amber approaching, orange inside it.
      const pressure = health.lastPressure
      const tone = state.status === 'unavailable' ? '#d08700'
        : state.status !== 'ok' ? '#8a8f98'
        : errors > 0 ? '#e5484d'
        : pressure === undefined ? '#22a06b'
        : pressure >= 65 ? '#e5484d'
        : pressure >= 50 ? '#d08700'
        : '#22a06b'
      const pressureText = pressure === undefined ? '' : Math.round(pressure) + '%'
      // Shortest possible line: the pressure, or the error count when red.
      const collapsed = state.status === 'unavailable'
        ? 'MC · —'
        : state.status !== 'ok'
          ? 'MC · …'
          : errors > 0
            ? 'MC · ' + errors + ' err'
            : pressureText !== ''
              ? 'MC · ' + pressureText
              : 'MC · ' + passes + ' pass'
      const lastSeen = timeOf(health.lastEventAt)
      const scopeLabel = health.scope === 'session' ? 'this session' : 'all sessions'
      // The pill's hover bubble mirrors the native pills' tooltip (one dark
      // rounded line); the full diagnostic title lives on the panel only.
      const tipText = state.status === 'unavailable'
        ? t('tip.unavailable')
        : state.status !== 'ok'
          ? t('tip.connecting')
          : errors > 0
            ? t('tip.errors', { n: errors })
            : pressureText !== ''
              ? health.projectMemories !== undefined
                ? t('tip.pressureWithMemories', { pressure: pressureText, memories: fmtInt(health.projectMemories) })
                : t('tip.pressure', { pressure: pressureText })
              : t('tip.live')

      const inDock = placement === 'statusbar'
      // The official pill skin: hover + open keep the interactive background
      // (injected once — inline styles cannot express :hover), and the pill
      // rides in the official Tooltip bubble when the primitives module exists.
      const pillCore = el('button', {
        type: 'button',
        'data-mc-surface': '1',
        'aria-label': tipText,
        'aria-haspopup': 'dialog',
        'aria-expanded': open,
        onClick: () => { setOpen((value) => !value) },
        // The official pill's hover/open skin, driven by state: an injected
        // :hover rule kept losing to (or sticking past) the inline styles, so
        // the background is computed here instead — same token, no specificity.
        onMouseEnter: () => setHovered(true),
        onMouseLeave: () => setHovered(false),
        style: {
          pointerEvents: 'auto',
          display: 'inline-flex',
          alignItems: 'center',
          // In the dock row: adopt the neighbouring pills' skin (12/20 tertiary
          // tier, transparent, nowrap, tabular figures) so the row reads as one
          // set. The overlay fallback keeps its own compact monospace badge.
          gap: inDock ? 5 : 6,
          font: inDock ? 'inherit' : '11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace',
          fontVariantNumeric: inDock ? 'tabular-nums' : undefined,
          padding: inDock ? '1px 8px' : '4px 9px',
          borderRadius: inDock ? 'var(--dsw-radius-sm, 6px)' : 999,
          border: inDock ? 'none' : '1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,.35))',
          // Hover/open skin (the official pill's token), computed from state.
          // The dock's own stylesheet paints buttons a static grey, so the
          // resting state must be an EXPLICIT transparent — leaving it unset
          // lets that grey through, and a :hover rule cannot win against the
          // inline style anyway.
          background: inDock
            ? (hovered || open ? 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.16))' : 'transparent')
            : 'transparent',
          color: errors > 0 && state.status === 'ok'
            ? 'var(--dsw-alias-label-error, #e5484d)'
            : inDock
              ? 'var(--dsw-alias-label-tertiary, currentColor)'
              : 'var(--dsw-alias-label-secondary, currentColor)',
          cursor: 'pointer',
          whiteSpace: 'nowrap',
          transition: 'background-color .12s ease',
        },
      }, [
        el('span', {
          key: 'dot',
          style: {
            width: inDock ? 6 : 7,
            height: inDock ? 6 : 7,
            borderRadius: '50%',
            background: tone,
            display: 'inline-block',
            flex: '0 0 auto',
          },
        }),
        el('span', { key: 'text' }, collapsed),
      ])
      const pill = Tooltip !== undefined
        ? el(Tooltip, { label: tipText, side: 'top', delayMs: 200, disabled: open }, pillCore)
        : pillCore

      if (!open) {
        return placement === 'overlay'
          ? el('div', { style: { position: 'fixed', right: 12, bottom: 10, zIndex: 40, pointerEvents: 'none', anchorName } }, pill)
          // Dock entry root: shrink-wraps the pill (like the neighbouring stat
          // pills' anchor) and inherits the dock row's 12/20 text tier, and its
          // `anchorName` makes this wrapper the dialog's CSS anchor.
          : el('div', {
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              minWidth: 0,
              pointerEvents: 'auto',
              anchorName,
              fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
              lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
            },
          }, pill)
      }

      // ---- Panel v3: status dot + pressure gauge, label-grid summary,
      // categorized operation feed. System font for prose, tabular numerals
      // for figures; the old full-monospace panel read like a debug console.
      const statusMeta = {
        ok: [t('status.ok'), '#22a06b'],
        connecting: [t('status.connecting'), '#d08700'],
        unavailable: [t('status.unavailable'), '#e5484d'],
      }
      const [statusLabel, statusTone] = statusMeta[state.status] ?? [String(state.status), '#8a8f98']
      const pressureValue = pressure === undefined ? undefined : Math.round(pressure)
      /** Ledger precision: two decimals, so O and the big %-age can differ
       * honestly (73.00% vs the rounded 73%). */
      const pressureExact = pressure === undefined ? undefined : pressure.toFixed(2)
      const pressureTone = pressureValue === undefined ? 'inherit' : pressureValue >= 85 ? '#e5484d' : pressureValue >= 60 ? '#d08700' : '#22a06b'

      /** Ledger cell → the full name a hover shows (official Tooltip). */
      const LEDGER_LABELS = {
        O: t('ledger.O'),
        L: t('ledger.L'),
        M: t('ledger.M'),
        P: t('ledger.P'),
        U: t('ledger.U'),
        T: t('ledger.T'),
        K: t('ledger.K'),
        V: t('ledger.V'),
        R: t('ledger.R'),
        E: t('ledger.E'),
      }

      /** One dense single-letter line; every cell is hoverable and shows its
       * full name through the official Tooltip (when the primitives module
       * exists). Cells stay on one line, wrapping only as a last resort. */
      const kv = (cells) => {
        const parts = []
        cells.forEach((cell) => {
          if (cell === '' || cell === undefined || cell === null) return
          const label = LEDGER_LABELS[cell.charAt(0)]
          const span = el('span', { style: { minWidth: 0 } }, cell)
          parts.push(label !== undefined && Tooltip !== undefined
            ? el(Tooltip, { key: 't-' + cell, label, side: 'top', delayMs: 200 }, span)
            : span)
        })
        if (parts.length === 0) return null
        const withSeparators = []
        parts.forEach((part, index) => {
          if (index > 0) withSeparators.push(el('span', { key: 'sep-' + index, style: { opacity: 0.45 } }, '·'))
          withSeparators.push(part)
        })
        return el('div', {
          key: 'kv-' + cells.filter(Boolean).join('').slice(0, 10),
          style: { display: 'flex', flexWrap: 'wrap', columnGap: 6, rowGap: 2, padding: '2.5px 0', fontVariantNumeric: 'tabular-nums', alignItems: 'baseline', minWidth: 0 },
        }, withSeparators)
      }

      // The single-letter ledger (compact enough to stay on ONE line):
      //   O occupancy % (native projection, 2dp)   L post-compaction ledger
      //   M memories in this project               P promoted in 24h
      //   U unverified rows                        T last maintenance tick
      //   K ttl-killed / V verified / R revised    E errors
      const projectTotal = health.memoryStats !== undefined && health.memoryStats.total !== undefined
        ? health.memoryStats.total
        : health.projectMemories
      const mt = health.maintenanceLast
      const summaryRows = [
        kv([
          pressureExact !== undefined ? 'O ' + pressureExact + '%' : '',
          health.lastTokens !== undefined && health.lastContextWindow
            ? 'L ' + compactTok(health.lastTokens) + '/' + compactTok(health.lastContextWindow)
            : '',
          projectTotal !== undefined ? 'M ' + fmtInt(projectTotal) : '',
          health.promote24h > 0 ? 'P ' + fmtInt(health.promote24h) : '',
          health.memoryStats !== undefined && health.memoryStats.unverified !== undefined
            ? 'U ' + fmtInt(health.memoryStats.unverified)
            : '',
          mt === undefined ? '' : typeof mt.at === 'number' ? 'T ' + timeShort(mt.at) : 'T',
          mt !== undefined && mt.expired ? 'K ' + fmtInt(mt.expired) : '',
          mt !== undefined && mt.verified ? 'V ' + fmtInt(mt.verified) : '',
          mt !== undefined && mt.updated ? 'R ' + fmtInt(mt.updated) : '',
          errorsSinceBoot > 0 ? 'E ' + fmtInt(errorsSinceBoot) : '',
        ]),
      ]

      const records = recordsOf(state.recent, t)
      const noise = noiseLine(state.recent, t)
      const recordNodes = records.length === 0
        ? [el('div', { key: 'empty', style: { padding: '4px 0', opacity: 0.55 } }, state.status === 'unavailable' ? t('records.noRoute') : t('records.empty'))]
        : records.slice(0, MAX_RECORDS).map((record, index) => {
          const meta = RECORD_CATEGORIES[record.category] === undefined ? RECORD_CATEGORIES.archive : RECORD_CATEGORIES[record.category]
          const label = t(meta.labelKey)
          const body = record.detail !== '' ? record.detail : typeof record.summary === 'string' ? record.summary : ''
          const folded = record.count > 1 ? body + ' · ' + t('records.folded', { n: record.count }) : body
          return el('div', {
            key: 'record-' + index,
            title: label + (record.count > 1 ? ' ×' + record.count : '') + (record.summary !== '' && record.summary !== body ? '\n' + record.summary : ''),
            style: {
              display: 'flex',
              gap: 8,
              alignItems: 'center',
              padding: '5px 0',
              borderTop: index === 0 ? 'none' : '1px solid rgba(127,127,127,.12)',
            },
          }, [
            el('span', { key: 'dot', style: { flex: '0 0 auto', width: 7, height: 7, borderRadius: 4, background: meta.tone } }),
            el('span', { key: 'label', style: { flex: '0 0 auto' } }, label),
            el('span', {
              key: 'detail',
              style: { flex: '1 1 auto', minWidth: 0, opacity: 0.6, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
            }, folded),
            el('span', { key: 'at', style: { flex: '0 0 auto', opacity: 0.45, fontVariantNumeric: 'tabular-nums' } }, timeShort(record.at)),
          ])
        })

      const sectionTitle = (key, title, extra) => el('div', {
        key,
        style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', margin: '10px 0 3px' },
      }, [
        el('span', { key: 't', style: { fontSize: 10, letterSpacing: '.08em', textTransform: 'uppercase', opacity: 0.5 } }, title),
        extra === undefined ? null : el('span', { key: 'e', style: { fontSize: 10.5, opacity: 0.5 } }, extra),
      ])

      const panel = el('div', {
        'data-mc-surface': '1',
        className: 'mc-stat-panel',
        role: 'dialog',
        'aria-label': 'Magic Context',
        style: {
          // Placement AND skin live in the injected `.mc-stat-panel`
          // stylesheet (the shell's dialogs keep their panel CSS in
          // `dialogCss.panel` the same way); this inline `position-anchor`
          // binds the dialog to this badge's pill wrapper, and `pointerEvents`
          // re-arms the overlay-fallback's click-through wrapper.
          positionAnchor: anchorName,
          pointerEvents: 'auto',
        },
      }, [
        el('div', { key: 'head', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } }, [
          el('div', { key: 'who', style: { display: 'flex', alignItems: 'center', gap: 7 } }, [
            el('span', { key: 'dot', style: { width: 8, height: 8, borderRadius: 4, background: statusTone, boxShadow: '0 0 6px ' + statusTone } }),
            el('strong', { key: 'title', style: { fontSize: 12.5, fontWeight: 600, letterSpacing: '.01em' } }, 'Magic Context'),
            el('span', { key: 'status', style: { fontSize: 10.5, opacity: 0.55 } }, statusLabel),
          ]),
          pressureValue === undefined
            ? el('span', { key: 'p', style: { fontSize: 10.5, opacity: 0.4 } }, '—')
            : el('span', {
              key: 'p',
              style: { fontSize: 17, fontWeight: 600, lineHeight: 1, color: pressureTone, fontVariantNumeric: 'tabular-nums' },
            }, pressureValue + '%'),
        ]),
        el('div', { key: 'summary', style: { marginTop: 8, paddingTop: 8, borderTop: '1px solid rgba(127,127,127,.14)' } }, summaryRows),
        sectionTitle('records-head', t('records.head'), records.length === 0 ? undefined : t('records.count', { n: records.length })),
        el('div', { key: 'records', style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)' } }, recordNodes),
        el('div', {
          key: 'foot',
          title: noise === '' ? undefined : t('records.beats', { beats: noise }),
          style: { marginTop: 8, paddingTop: 6, borderTop: '1px solid rgba(127,127,127,.14)', opacity: 0.45, fontSize: 10.5 },
        }, t('records.foot')),
      ])

      // The dialog leaves the dock — and the composer's fixed-position
      // containing block — by portaling to the document body, like the shell's
      // stat dialogs. Without `react-dom` it renders inline and the
      // stylesheet's no-anchor branch keeps it at the viewport corner.
      const panelNode = createPortal !== undefined && typeof document !== 'undefined'
        ? createPortal(panel, document.body)
        : panel

      return placement === 'overlay'
        ? el('div', {
          style: { position: 'fixed', right: 12, bottom: 10, zIndex: 40, display: 'flex', flexDirection: 'column', alignItems: 'flex-end', pointerEvents: 'none', anchorName },
        }, [panelNode, pill])
        : el('div', {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            minWidth: 0,
            pointerEvents: 'auto',
            anchorName,
            fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
            lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
          },
        }, [panelNode, pill])
    }

    /**
     * The dock pill (`conversation.composer.dock`, the composer's status row).
     *
     * The seat is session-scoped, so the framework hands the component the
     * current `sessionId`; that id is what scopes both telemetry requests to the
     * conversation in front of the user. A shell that omits it (or an older
     * shell) degrades to the Host's whole-store view instead of failing.
     */
    function StatusBarBadge(props) {
      return TelemetryBadge({
        placement: 'statusbar',
        sessionId: props === undefined || props === null ? undefined : props.sessionId,
        t: props === undefined || props === null ? undefined : props.t,
      })
    }

    /** The floating pill (`shell.overlay`), used only when the status seat never appears. */
    function OverlayBadge(props) {
      return TelemetryBadge({
        placement: 'overlay',
        t: props === undefined || props === null ? undefined : props.t,
      })
    }

    /* ------------------------------------------------------------------ *
     * Plugin face
     * ------------------------------------------------------------------ */

    /**
     * Register the telemetry pill and the settings card.
     *
     * The pill goes into the composer's dock row (`conversation.composer.dock`,
     * the "status bar" under the input line) next to the activity and Token
     * usage pills, but ONLY there — one seat, so no duplicate pill. The
     * `shell.overlay` registration is the fallback for a shell that never
     * declares that seat, and it is dropped as soon as the dock seat arrives
     * (so the two never coexist). The overlay is mounted only after
     * {@link OVERLAY_FALLBACK_MS} so a normal boot shows no corner flash, and
     * a shell whose composer never mounts still gets a badge.
     *
     * Both seats are taken through `ctx.slots.inject`, which tolerates a late
     * declaration, and both registrations live on the parent context, so the
     * badge survives a deployment without the settings domain. The card waits
     * on `configForms` through `ctx.inject` rather than a hard plugin
     * dependency, so the badge is never held back by it.
     *
     * @param ctx - the browser plugin context.
     */
    function apply(ctx) {
      // The live strip (conversation.input.dock) and the per-Turn frozen blocks
      // (conversation.chat.turnTail) were REMOVED by decision on 2026-10-07:
      // the session stream now carries the durable record — one `notice` entry
      // per action-bearing management pass, appended by the adapter itself
      // (src/dsh/session-notice.ts) and rendered natively by the transcript.
      // The pill + panel below remain the real-time/telemetry surface.

      // The dictionaries are registered in an effect so a reload re-registers
      // them: `locale.register` throws on a duplicate namespace+locale, and the
      // effect's disposer drops the entries before the re-run.
      ctx.effect(
        () => ctx.locale.register(LOCALE_NS, { zh: DICTIONARIES.zh, en: DICTIONARIES.en }),
        'magic-context: dictionaries',
      )
      // `bind` returns one stable function that resolves the ACTIVE language on
      // every call, so these thunks follow a switch without being re-created.
      const t = ctx.locale.bind(LOCALE_NS)
      const telemetryLabel = () => t('label.telemetry')

      // The dialog's placement stylesheet (see `PANEL_CSS`). One idempotent
      // <style> per document; the disposer removes it so an unload leaves
      // nothing behind.
      ctx.effect(() => {
        if (typeof document === 'undefined') return
        let tag = document.getElementById(PANEL_STYLE_ID)
        if (tag === null) {
          tag = document.createElement('style')
          tag.id = PANEL_STYLE_ID
          tag.textContent = PANEL_CSS
          document.head.appendChild(tag)
        }
        return () => {
          if (tag !== null) tag.remove()
          tag = null
        }
      }, 'magic-context: dialog placement styles')

      ctx.effect(() => {
        let overlayOff
        let seatTaken = false
        const mountOverlay = () => {
          if (seatTaken || overlayOff !== undefined) return
          overlayOff = ctx.slots.inject('shell.overlay', () => ctx.slots.register({
            name: 'shell.overlay',
            id: 'magic-context.telemetry',
            order: 100,
            label: telemetryLabel,
            locale: LOCALE_NS,
          }, OverlayBadge))
        }
        const unmountOverlay = () => {
          if (overlayOff === undefined) return
          const off = overlayOff
          overlayOff = undefined
          off()
        }
        const fallback = setTimeout(mountOverlay, OVERLAY_FALLBACK_MS)
        const seatOff = ctx.slots.inject(STATUS_SEAT, () => {
          seatTaken = true
          clearTimeout(fallback)
          const offPill = ctx.slots.register({
            name: STATUS_SEAT,
            id: 'magic-context.telemetry',
            order: STATUS_SEAT_ORDER,
            label: telemetryLabel,
            locale: LOCALE_NS,
          }, StatusBarBadge)
          unmountOverlay()
          return offPill
        })
        return () => {
          clearTimeout(fallback)
          seatOff()
          unmountOverlay()
        }
      }, 'magic-context: telemetry badge')

      // The model catalog is optional: without `remote.session` (or its
      // `modelCatalog` RPC) the card stays on plain text for the verify pin.
      const catalog = createModelCatalog()
      ctx.inject(['remote', 'remote.session'], (remoteCtx) => {
        catalog.attach(remoteCtx)
      })

      ctx.inject(['configForms'], (settingsCtx) => {
        const scope = settingsCtx.configForms.get(CFG_NS)
        const Card = makeCard(scope, catalog)
        settingsCtx.effect(() => settingsCtx.configForms.whileServed([CFG_NS], () => {
          const offItem = ctx.slots.inject('plugins.item', () => ctx.slots.register({
            name: 'plugins.item',
            id: CFG_NS,
            order: 20,
            label: () => t('title'),
            locale: LOCALE_NS,
          }, Card))
          const offRow = ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
            name: 'plugins.row.config',
            key: ROW_CONFIG_KEY,
            order: 20,
            locale: LOCALE_NS,
          }, Card))
          return () => {
            offItem()
            offRow()
          }
        }), 'magic-context: settings card')
      })
    }

    /**
     * `apply` is the only thing the loader needs. `__diagnostics` exists so the
     * record mapping can be exercised against a real journal outside a browser
     * (this repo has no client test runner): feed it journal rows and compare
     * what the panel would print. It is pure and reads nothing.
     */
    return {
      name: 'magic-context-client',
      inject: ['slots', 'locale'],
      apply,
      __diagnostics: {
        recordOf, recordsOf, recordCounts, noiseLine, dictionaryKeys, dictionaryTranslator, dictionaries: DICTIONARIES,
        // The category table the panel renders from. Exposed so node-side checks
        // use THIS table instead of a hand-copied mirror — the mirror had
        // already drifted (`maintain` was missing) and the records-check script
        // crashed on it instead of reporting a category it did not know.
        recordCategories: RECORD_CATEGORIES,
        /** The verify-pin picker reads the host model catalog; pinned on node. */
        createModelCatalog,
        /** The pin-pair write semantics (pure; pinned by the client spec). */
        routePairOps,
        // The number/text formatters are the panel's display contract; the
        // node-side spec pins them so a formatting regression (the scope bug
        // that briefly unmounted the pill) cannot come back silently.
        compactTok, fmtInt, spanOf, trimSummary, timeShort,
        // The pill's "is anything wrong NOW" window: pinned by
        // tests/client-pure.spec.ts so the badge cannot silently fall back to the
        // cumulative count (it stayed red for 21.5 h of uptime on provider-side
        // failures the adapter had already handled).
        countRecentErrors, errorRecentMs: ERROR_RECENT_MS,
      },
    }
  },
})
