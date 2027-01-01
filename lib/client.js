// dsh-auto-approve-lite — browser half.
//
// Loaded by dsh-client-modules at /plugins/dsh-auto-approve-lite/client.js and
// executed through the vendored cordis Loader's lazy-CJS module table
// (window.__ModuleLoader__.load), so the factory body is plain CJS.
//
// What it does, and nothing else:
//   * the Host half decides, per conversation, whether a call is covered by the
//     armed tier. Calls outside the tier arrive here as approvals whose reason
//     starts with ⛔ — this half shows WHY and never answers those itself;
//   * approvals that are NOT marked ⛔ are answered with `allowed-once` while a
//     conversation is armed, and flash "已自动放行 <tool>";
//   * every approval seen in a conversation becomes one record (自动 / 手动,
//     the tier in effect at the time, the tool, the reason), shown in the
//     conversation's 「审批记录」 tab;
//   * a chip in the conversation's own title bar says what is armed, ✕ stops it
//     — it is registered per conversation, so it never follows you elsewhere;
//   * Settings → 自动审批 picks the tier and explains it.
//
// It never intercepts Host events, never changes policy, presets, tools or
// sandbox behaviour: it only answers pending interactions that the shipped
// approval UI already published through uiSession.

;(function () {
  const root = typeof window === 'undefined' ? globalThis : window
  if (!root.__ModuleLoader__ || typeof root.__ModuleLoader__.load !== 'function') return

  root.__ModuleLoader__.load({
    id: 'dsh-auto-approve-lite',
    factory: createPlugin,
  })

  function createPlugin (require) {
    const React = require('react')
    const h = React.createElement
    return {
      name: 'dsh-auto-approve-lite',
      inject: ['slots', 'uiSession', 'sessions', 'remote'],
      apply (ctx) {
        // Older clients own this field. Newer ones provide a separate Cordis service.
        if (Object.hasOwn(ctx.uiSession, 'sessionStatus')) return mount(ctx)
        // 0.4 uses a colon and normalizes the dotted 0.3 key even if the
        // provider is not mounted yet. Subscribe only once across both APIs.
        const key = ctx.get?.('uiSession:sessionStatus') ? 'uiSession:sessionStatus' : 'uiSession.sessionStatus'
        ctx.inject([key], mount)
      },
    }

    // Keep each activation's subscriptions and in-flight work separate on reload.
    function mount (ctx) {
      const STORE_AUTO = 'dsh-auto-approve-lite/v1'
      /** Old browser ledger, retained only until the Host acknowledges migration. */
      const STORE_RECORDS = 'dsh-auto-approve-lite/records/v1'
      /** Normal upserts awaiting an explicit acknowledgement from the Host. */
      const STORE_RECORD_OUTBOX = 'dsh-auto-approve-lite/records-outbox/v1'
      const RECORDS_ROUTE = '/api/auto-approve-lite/records'
      const RECORD_BATCH = 100
      /** The tier the Host half is armed with. */
      const STORE_LEVEL = 'dsh-auto-approve-lite/level/v1'
      const STORE_SESSION_LEVELS = 'dsh-auto-approve-lite/session-levels/v1'
      const STORE_PINNED = 'dsh-auto-approve-lite/pinned/v1'
      /** Storage schema of this build; a different value drops the old state. */
      const STORE_SCHEMA = 'dsh-auto-approve-lite/schema'
      const SCHEMA = '3'
      const FLASH_MS = 2200
      const PILL_CSS = `
        @container (max-width: 460px) {
          [data-auto-approve-pill] .auto-approve-state {
            display: block; max-inline-size: 7em; overflow: hidden; text-overflow: ellipsis;
          }
        }
      `
      const LEVELS = ['low', 'medium', 'high']
      const LEVEL_NAME = { low: '低档', medium: '中档', high: '高档' }
      const LEVEL_TITLE = { low: '工作区内', medium: '工作区外与联网', high: '完全放开' }
      const LEVEL_ABOUT = {
        low: '自动放行：只读工具、web 搜索/抓取、工作区内读写，以及工作区外的「读」（命令名不认识也没关系）。但读取凭据 / 密钥 / 系统目录仍会拦；工作区外的写、下载、联网也会拦。',
        medium: '再加：工作区外写文件、下载到工作区外、没有本地落点的联网（curl 直接输出、pip install、git push、发布、ssh 等）。',
        high: '自动批准本会话的工具审批，包括扩大沙箱权限的请求；忽略自定义强制确认。只批准当次，不更改会话的默认权限。',
      }
      /** The Host prefixes reasons it does not want auto-answered with this. */
      const BLOCK_MARK = '⛔ '
      /** Scrollbars of whatever scrolls the records tab; injected only while it is mounted. */
      const RECORDS_SCROLLBAR_CSS = [
        ':has([data-auto-approve-records="1"])::-webkit-scrollbar{width:22px;height:22px}',
        ':has([data-auto-approve-records="1"])::-webkit-scrollbar-track{background:transparent}',
        ':has([data-auto-approve-records="1"])::-webkit-scrollbar-thumb{background:rgba(125,125,125,0.5);border-radius:11px;border:5px solid transparent;background-clip:padding-box}',
        ':has([data-auto-approve-records="1"])::-webkit-scrollbar-thumb:hover{background:rgba(125,125,125,0.72);background-clip:padding-box}',
      ].join('')

      // Drop only the old arming list once. The ledger survives schema updates.
      if (readJson(STORE_SCHEMA, '') !== SCHEMA) {
        try {
          if (root.localStorage) root.localStorage.removeItem(STORE_AUTO)
        } catch (error) {
          /* storage unavailable: nothing to migrate */
        }
        writeJson(STORE_SCHEMA, SCHEMA)
      }

      let level = LEVELS.includes(readJson(STORE_LEVEL, 'medium')) ? readJson(STORE_LEVEL, 'medium') : 'medium'
      let pinned = readJson(STORE_PINNED, false) === true
      const armErrors = new Map()
      const message = (zh, en) => ctx.get?.('locale')?.resolveText?.({ zh, en }) ?? zh
      const readError = message('无法确认宿主档位，请手动审批。', 'Tier unconfirmed. Review requests manually.')
      // The Host owns arming. Local state is a cache until the Host confirms it.
      const auto = new Set(loadAuto())
      const savedSessionLevels = readJson(STORE_SESSION_LEVELS, {})
      const sessionLevels = new Map(savedSessionLevels && typeof savedSessionLevels === 'object' && !Array.isArray(savedSessionLevels)
        ? Object.entries(savedSessionLevels).filter(([, value]) => LEVELS.includes(value))
        : [])
      /** Conversations this page load has already told the Host about. */
      const told = new Set()
      const armEpoch = new Map()
      const armPendingKey = new Map()
      const armWrites = new Set()
      const armReads = new Map()
      const detached = new Set()
      const detachEpoch = new Map()
      const detachedInteractions = new WeakSet()
      let disposed = false
      /** Session-local caches and write queues. The Host ledger is authoritative. */
      const ledgers = new Map()
      /** Map(sessionId -> Map(callId -> command)) as read from the Host journal. */
      const commands = new Map()
      /** sessionId -> approval interaction currently waiting there. */
      const pending = new Map()
      /** '<sessionId>:<key>' -> ledger id, for updating the same row after an answer. */
      const seen = new Map()
      /** '<sessionId>:<key>' of interactions this half already answered. */
      const answered = new Set()

      let currentId
      let flash
      let flashTimer
      // Subscribers read their own session state; publishing never needs a sorted ledger.
      let view = 0
      const listeners = new Set()

      function readJson (key, fallback) {
        try {
          const raw = root.localStorage && root.localStorage.getItem(key)
          if (!raw) return fallback
          const parsed = JSON.parse(raw)
          return parsed === null || parsed === undefined ? fallback : parsed
        } catch (error) {
          return fallback
        }
      }

      function writeJson (key, value) {
        try {
          if (!root.localStorage) return false
          root.localStorage.setItem(key, JSON.stringify(value))
          return true
        } catch (error) {
          return false
        }
      }

      function ledgerFor (sessionId) {
        let ledger = ledgers.get(sessionId)
        if (!ledger) {
          ledger = { host: new Map(), legacy: [], migrated: new Map(), outbox: new Map(), version: 0, queued: 0 }
          ledgers.set(sessionId, ledger)
        }
        return ledger
      }

      function validRecord (row) {
        return typeof row?.key === 'string' && row.key !== ''
          && Number.isFinite(row.at) && Number.isFinite(new Date(row.at).getTime())
          && (row.decision === 'auto' || row.decision === 'manual') && LEVELS.includes(row.level)
          && typeof row.tool === 'string' && typeof row.note === 'string'
          && (row.callId === undefined || typeof row.callId === 'string')
          && (row.command === undefined || typeof row.command === 'string')
      }

      function storedRecordSessions (value) {
        return value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : []
      }

      /** Re-read the origin's storage before changing one session so other sessions are kept. */
      function updateStoredRecords (store, sessionId, change) {
        try {
          const storage = root.localStorage
          if (!storage) return false
          const saved = new Map(storedRecordSessions(JSON.parse(storage.getItem(store) ?? '{}')))
          const existing = saved.get(sessionId)
          const next = change(Array.isArray(existing) ? existing : [])
          if (next.length) saved.set(sessionId, next)
          else saved.delete(sessionId)
          if (saved.size) storage.setItem(store, JSON.stringify(Object.fromEntries(saved)))
          else storage.removeItem(store)
          return true
        } catch {
          return false
        }
      }

      /** Compare the acknowledged snapshots, including content, before retiring them. */
      function forgetStoredRecords (store, sessionId, entries) {
        const sent = new Set(entries.map(entry => JSON.stringify(entry)))
        updateStoredRecords(store, sessionId, rows => rows.filter(row => !sent.has(JSON.stringify(row))))
      }

      function loadStoredRecords () {
        for (const [sessionId, rows] of storedRecordSessions(readJson(STORE_RECORDS, {}))) {
          if (!sessionId || !Array.isArray(rows)) continue
          // Invalid legacy rows are kept in storage, but must not block valid rows in the same batch.
          ledgerFor(sessionId).legacy = rows.filter(validRecord)
        }
        for (const [sessionId, rows] of storedRecordSessions(readJson(STORE_RECORD_OUTBOX, {}))) {
          if (!sessionId || !Array.isArray(rows)) continue
          const ledger = ledgerFor(sessionId)
          for (const row of rows) if (validRecord(row)) ledger.outbox.set(row.key, row)
        }
        for (const sessionId of ledgers.keys()) void flushRecords(sessionId)
      }

      function queueRecords (sessionId, entries) {
        const ledger = ledgerFor(sessionId)
        for (const entry of entries) ledger.outbox.set(entry.key, entry)
        ledger.sorted = undefined
        ledger.queued++
        ledger.outboxSaveFailed = !updateStoredRecords(STORE_RECORD_OUTBOX, sessionId, rows => [
          ...rows.filter(row => !ledger.outbox.has(row?.key)), ...ledger.outbox.values(),
        ])
        void flushRecords(sessionId)
      }

      /** Serialize a session's writes so an older pending outcome cannot arrive after its update. */
      async function flushRecords (sessionId) {
        if (disposed || typeof fetch !== 'function') return
        const ledger = ledgerFor(sessionId)
        if (ledger.writing) return
        ledger.writing = true
        let wrote = false
        let queuedAtSend
        try {
          while (!disposed) {
            queuedAtSend = ledger.queued
            const migration = ledger.outbox.size === 0
            const entries = (migration ? ledger.legacy : [...ledger.outbox.values()]).slice(0, RECORD_BATCH)
            if (!entries.length) break
            const response = await fetch(RECORDS_ROUTE, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId, entries, ...(migration ? { migration: true } : {}) }),
            })
            if (!response.ok || (await response.json())?.ok !== true) throw new Error('records not acknowledged')
            ledger.sorted = undefined
            ledger.version++
            wrote = true
            forgetStoredRecords(migration ? STORE_RECORDS : STORE_RECORD_OUTBOX, sessionId, entries)
            if (migration) {
              ledger.legacy.splice(0, entries.length)
              // A migration may have collided with a newer row on the Host. Keep an
              // imported row provisional until the Host's version has been read.
              for (const entry of entries) ledger.migrated.set(entry.key, entry)
            } else {
              for (const entry of entries) {
                ledger.host.set(entry.key, entry)
                if (ledger.outbox.get(entry.key) === entry) ledger.outbox.delete(entry.key)
              }
            }
            if (!ledger.outbox.size) ledger.outboxSaveFailed = false
            ledger.writeFailed = false
          }
        } catch {
          ledger.writeFailed = true
        } finally {
          ledger.writing = false
          // A new live update may have arrived while the failed request was in flight.
          if (ledger.writeFailed && queuedAtSend !== ledger.queued) void flushRecords(sessionId)
          if (!disposed && !detached.has(sessionId)) {
            if (wrote && (ledger.loaded || sessionId === currentId)) void readRecords(sessionId)
            publish()
          }
        }
      }

      async function readRecords (sessionId) {
        if (!sessionId || disposed || detached.has(sessionId) || typeof fetch !== 'function') return
        const ledger = ledgerFor(sessionId)
        if (ledger.reading) return
        const read = Symbol()
        const epoch = detachEpoch.get(sessionId)
        const version = ledger.version
        ledger.reading = read
        try {
          const response = await fetch(`${RECORDS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`, { cache: 'no-store' })
          const body = response.ok ? await response.json() : undefined
          if (disposed || epoch !== detachEpoch.get(sessionId) || version !== ledger.version) return
          if (body?.ok !== true || !Array.isArray(body.entries) || !body.entries.every(validRecord)) throw new Error('invalid records response')
          ledger.host = new Map(body.entries.map(entry => [entry.key, entry]))
          ledger.sorted = undefined
          ledger.migrated.clear()
          ledger.loaded = true
          ledger.readFailed = false
          enrichRecords(sessionId)
        } catch {
          if (!disposed && epoch === detachEpoch.get(sessionId) && version === ledger.version) ledger.readFailed = true
        } finally {
          if (ledger.reading === read) {
            ledger.reading = undefined
            if (!disposed) {
              if (version !== ledger.version) void readRecords(sessionId)
              publish()
            }
          }
        }
      }

      function refreshRecords (sessionId) {
        if (!sessionId || disposed || detached.has(sessionId)) return
        void readRecords(sessionId)
        const ledger = ledgerFor(sessionId)
        if (ledger.outbox.size || ledger.legacy.length) void flushRecords(sessionId)
        refreshCommands(sessionId)
      }

      /** Conversations left armed by an earlier page load. */
      function loadAuto () {
        const saved = readJson(STORE_AUTO, [])
        return Array.isArray(saved) ? saved.filter((id) => typeof id === 'string') : []
      }

      function saveAuto () {
        writeJson(STORE_AUTO, [...auto])
      }

      function saveSessionLevels () {
        writeJson(STORE_SESSION_LEVELS, Object.fromEntries(sessionLevels))
      }

      function subscribe (listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }

      /** '<sessionId>:<key>' of prompts the user closed with ✕. */
      const dismissed = new Set()

      /** The plain text of an approval reason (the Host may localize it). */
      function textOf (value) {
        if (typeof value === 'string') return value
        if (value && typeof value === 'object') return value.zh || value['zh-CN'] || value.en || ''
        return ''
      }

      /** Why the Host held this approval back, or undefined when it did not. */
      function blockedReasonOf (interaction) {
        for (const reason of [interaction.displayReason, interaction.reason]) {
          const text = textOf(reason)
          if (text.startsWith(BLOCK_MARK)) return text.slice(BLOCK_MARK.length)
        }
        return undefined
      }

      function blockedNeedOf (interaction) {
        const held = blockedReasonOf(interaction)
        const match = held === undefined ? undefined : /^\[([a-z-]+)\]/.exec(held)
        return match?.[1]
      }

      function levelFor (sessionId) {
        const scoped = sessionLevels.get(sessionId)
        return LEVELS.includes(scoped) ? scoped : level
      }

      function raiseTargetFor (interaction) {
        const need = blockedNeedOf(interaction)
        if (need === undefined) return 'high'
        return need === 'ask-rule' || need === 'danger' || need === 'sensitive' || need === 'unknown' ? 'high' : 'medium'
      }

      /** Every record of one conversation, newest first. */
      function recordsOf (sessionId) {
        const ledger = ledgers.get(sessionId)
        if (!ledger) return []
        if (ledger.sorted) return ledger.sorted
        const rows = new Map(ledger.host)
        for (const entry of ledger.migrated.values()) if (!rows.has(entry.key)) rows.set(entry.key, entry)
        for (const entry of ledger.legacy) if (!rows.has(entry.key)) rows.set(entry.key, entry)
        for (const entry of ledger.outbox.values()) rows.set(entry.key, entry)
        ledger.sorted = [...rows.values()].sort((left, right) => right.at - left.at)
        return ledger.sorted
      }

      /**
       * Append one record for a conversation.
       * @param sessionId - the conversation.
       * @param interaction - the approval being recorded.
       * @param decision - 'auto' or 'manual'.
       * @param note - why it was or was not released.
       */
      function record (sessionId, interaction, decision, note, recordedLevel = levelFor(sessionId)) {
        if (disposed || detached.has(sessionId)) return
        const id = `${sessionId}:${interaction.key}`
        const ledger = ledgerFor(sessionId)
        const previousKey = seen.get(id)
        const previous = ledger.outbox.get(previousKey) ?? ledger.host.get(previousKey)
        const recordNote = note === undefined ? '' : String(note)
        let entry
        if (previous) {
          entry = { ...previous, decision, level: recordedLevel, note: recordNote }
        } else {
          // DSH's approval:N keys restart on reload, so persist a separate ledger id.
          const key = `${Date.now()}:${Math.random().toString(36).slice(2)}:${String(interaction.key)}`
          const callId = typeof interaction.callId === 'string' ? interaction.callId : undefined
          entry = {
            at: Date.now(),
            decision,
            tool: interaction.toolName === undefined || interaction.toolName === '' ? '工具调用' : String(interaction.toolName),
            level: recordedLevel,
            note: recordNote,
            key,
            callId,
            command: callId === undefined ? undefined : commands.get(sessionId)?.get(callId),
          }
          seen.set(id, key)
        }
        // Only the read already covering this approval may correct its initial tier.
        if (!told.has(sessionId)) armReads.get(sessionId)?.provisional.add(entry.key)
        queueRecords(sessionId, [entry])
        refreshCommands(sessionId)
      }

      /**
       * Read the Host journal of one conversation and attach the full command
       * line to the records that do not have it yet.
       * @param sessionId - the conversation.
       */
      function refreshCommands (sessionId) {
        if (typeof fetch !== 'function' || sessionId === '' || sessionId === undefined || disposed || detached.has(sessionId)) return
        const epoch = detachEpoch.get(sessionId)
        void fetch(`/api/auto-approve-lite/journal?sessionId=${encodeURIComponent(sessionId)}`)
          .then(response => response.ok ? response.json() : undefined)
          .then(body => {
            if (disposed || epoch !== detachEpoch.get(sessionId) || !Array.isArray(body?.entries)) return
            const byCallId = new Map()
            for (const one of body.entries) {
              if (typeof one.callId === 'string' && typeof one.command === 'string') byCallId.set(one.callId, one.command)
            }
            commands.set(sessionId, byCallId)
            enrichRecords(sessionId)
          })
          .catch(() => {})
      }

      function enrichRecords (sessionId) {
        const ledger = ledgers.get(sessionId)
        const byCallId = commands.get(sessionId)
        if (!ledger || !byCallId?.size) return
        const rows = new Map([...ledger.host, ...ledger.outbox])
        const changed = []
        for (const entry of rows.values()) {
          const found = byCallId.get(entry.callId)
          if (!entry.command && found) changed.push({ ...entry, command: found })
        }
        // Legacy rows are insert-only. Enrich them only after reading the Host's version.
        if (changed.length) {
          queueRecords(sessionId, changed)
          publish()
        }
      }

      /**
       * Invalidate the live session. The removal relay can also mean temporary
       * detachment, so keep the stored ledger for a later reattach.
       */
      function detach (sessionId) {
        detached.add(sessionId)
        detachEpoch.set(sessionId, Symbol())
        const interaction = pending.get(sessionId)
        if (interaction !== undefined) detachedInteractions.add(interaction)
        pending.delete(sessionId)
        commands.delete(sessionId)
        const ledger = ledgers.get(sessionId)
        if (ledger) ledger.reading = undefined
        armEpoch.set(sessionId, Symbol())
        armWrites.delete(sessionId)
        armReads.delete(sessionId)
        armPendingKey.delete(sessionId)
        armErrors.delete(sessionId)
        auto.delete(sessionId)
        sessionLevels.delete(sessionId)
        saveAuto()
        saveSessionLevels()
        told.delete(sessionId)
        for (const id of seen.keys()) if (id.startsWith(`${sessionId}:`)) seen.delete(id)
        for (const id of answered) if (id.startsWith(`${sessionId}:`)) answered.delete(id)
        for (const id of dismissed) if (id.startsWith(`${sessionId}:`)) dismissed.delete(id)
        if (flash?.sessionId === sessionId) {
          clearTimeout(flashTimer)
          flashTimer = undefined
          flash = undefined
        }
        publish()
      }

      function subscribeSessions (ctx) {
        if (!ctx.remote || typeof ctx.remote.$on !== 'function') return () => {}
        const offRemoved = ctx.remote.$on('api-session/removed', (sessionId) => {
          if (sessionId != null) detach(String(sessionId))
        })
        const offAdded = ctx.remote.$on('api-session/added', (summary) => {
          if (summary?.sessionId == null) return
          const sessionId = String(summary.sessionId)
          const reattached = detached.delete(sessionId)
          if (reattached) sync(ctx)
          if (reattached || sessionId === currentId) {
            void reconcileHost(sessionId)
            refreshRecords(sessionId)
          }
        })
        return () => {
          if (typeof offRemoved === 'function') offRemoved()
          if (typeof offAdded === 'function') offAdded()
        }
      }

      function publish () {
        view++
        for (const listener of [...listeners]) listener()
      }

      function noteFlash (sessionId, toolName) {
        flash = {
          sessionId,
          toolName: toolName === undefined || toolName === '' ? '工具调用' : String(toolName),
          until: Date.now() + FLASH_MS,
        }
        if (flashTimer !== undefined) clearTimeout(flashTimer)
        flashTimer = setTimeout(() => {
          flashTimer = undefined
          flash = undefined
          publish()
        }, FLASH_MS + 100)
      }

      /** Null means explicitly off. Undefined never counts as confirmation. */
      async function readHostLevel (sessionId) {
        try {
          const response = await fetch(`/api/auto-approve-lite/arm?sessionId=${encodeURIComponent(sessionId)}`, { cache: 'no-store' })
          const state = response.ok ? await response.json() : undefined
          if (state?.ok === true && (state.level === null || LEVELS.includes(state.level))) return state.level
        } catch { /* offline or malformed response */ }
        return undefined
      }

      function unconfirm (sessionId) {
        if (!auto.has(sessionId)) return
        told.delete(sessionId)
        armErrors.set(sessionId, readError)
        publish()
      }

      /** Answer one pending approval, unless the Host asked for a human. */
      async function answer (sessionId, expectedKey) {
        if (!told.has(sessionId) || !auto.has(sessionId) || disposed || detached.has(sessionId) || typeof fetch !== 'function') return
        const epoch = armEpoch.get(sessionId)
        const interaction = pending.get(sessionId)
        if (!interaction || typeof interaction.answer !== 'function') return
        if (expectedKey !== undefined && String(interaction.key) !== String(expectedKey)) return
        const key = String(interaction.key)
        if (armPendingKey.get(sessionId) === key) return
        if (interaction.answerable === false || blockedReasonOf(interaction) !== undefined) return
        const id = `${sessionId}:${key}`
        if (answered.has(id) || seen.has(id)) return
        // Supersede an older background read before rechecking this card.
        armReads.delete(sessionId)
        const hostLevel = await readHostLevel(sessionId)
        if (disposed || detached.has(sessionId) || epoch !== armEpoch.get(sessionId) || !auto.has(sessionId) || !told.has(sessionId)) return
        const live = pending.get(sessionId)
        if (live !== interaction || String(live?.key) !== key || armPendingKey.get(sessionId) === key || seen.has(id)) return
        if (hostLevel !== levelFor(sessionId) || blockedReasonOf(live) !== undefined || live.answerable === false) {
          holdPending(sessionId)
          if (hostLevel === undefined) unconfirm(sessionId)
          else applyHostArm(sessionId, hostLevel)
          publish()
          return
        }
        await grant(sessionId, interaction, 'auto', textOf(interaction.displayReason) || textOf(interaction.reason))
      }

      /** Reserve the interaction before answering; update its ledger row only on success. */
      async function grant (sessionId, interaction, decision, note) {
        if (disposed || detached.has(sessionId) || interaction.answerable === false || typeof interaction.answer !== 'function') return
        const id = `${sessionId}:${interaction.key}`
        if (answered.has(id)) return
        const recordedLevel = levelFor(sessionId)
        const epoch = detachEpoch.get(sessionId)
        answered.add(id)
        try {
          await interaction.answer('allowed-once')
        } catch {
          if (disposed || epoch !== detachEpoch.get(sessionId)) return
          answered.delete(id)
          if (pending.get(sessionId) === interaction) armPendingKey.set(sessionId, String(interaction.key))
          handOver(sessionId, interaction)
          publish()
          return
        }
        if (disposed || epoch !== detachEpoch.get(sessionId)) return
        record(sessionId, interaction, decision, note, recordedLevel)
        if (decision === 'auto') noteFlash(sessionId, interaction.toolName)
        publish()
      }

      /** Note one approval that waited for the human instead of being answered. */
      function handOver (sessionId, interaction) {
        const id = `${sessionId}:${interaction.key}`
        if (answered.has(id) || seen.has(id)) return
        const held = blockedReasonOf(interaction)
        const note = held !== undefined ? `超档：${held}` : textOf(interaction.displayReason) || textOf(interaction.reason)
        record(sessionId, interaction, 'manual', note)
      }

      // Preserve the request's original tier before a state change invalidates
      // its per-card check. A native answer or an existing row wins in handOver.
      function holdPending (sessionId) {
        const interaction = pending.get(sessionId)
        if (interaction === undefined) return
        armPendingKey.set(sessionId, String(interaction.key))
        handOver(sessionId, interaction)
      }

      /**
       * Release the held approval once, keeping the tier where it is.
       * @param sessionId - the conversation.
       */
      function allowOnce (sessionId, interaction) {
        if (!interaction || pending.get(sessionId) !== interaction) return
        return grant(sessionId, interaction, 'manual', '你点了「这次」：只放行这一次，档位没变。')
      }

      /**
       * Raise the tier so this class of call stops asking, then release the waiting one.
       * @param sessionId - the conversation.
       * @param ctx - the client plugin context.
       */
      async function raiseTier (sessionId, target, ctx, interaction) {
        if (pending.get(sessionId) !== interaction) return
        if (!interaction || interaction.answerable === false || !LEVELS.includes(target)) return
        const targetIndex = LEVELS.indexOf(target)
        if (targetIndex < LEVELS.indexOf(raiseTargetFor(interaction)) || targetIndex <= LEVELS.indexOf(levelFor(sessionId))) return
        const switched = switchTier(sessionId, target, ctx)
        const epoch = armEpoch.get(sessionId)
        if (!await switched || epoch !== armEpoch.get(sessionId) || !auto.has(sessionId)) return
        if (pending.get(sessionId) !== interaction) return
        await grant(sessionId, interaction, 'manual', message(`已放行本次，本对话后续按${LEVEL_NAME[target]}审批。`, `Approved this request. Future requests use the ${target} tier.`))
      }

      async function switchTier (sessionId, target, ctx) {
        if (!auto.has(sessionId) || !told.has(sessionId) || armWrites.has(sessionId)
            || ctx === undefined || disposed || detached.has(sessionId) || !LEVELS.includes(target)) return false
        if (target === levelFor(sessionId)) return true
        return changeArm(ctx, sessionId, target, '切换失败，请重试')
      }

      function applyHostArm (sessionId, hostLevel) {
        if (armErrors.get(sessionId) === readError) armErrors.delete(sessionId)
        if (hostLevel === null) {
          if (!auto.delete(sessionId)) return
          sessionLevels.delete(sessionId)
          told.delete(sessionId)
          armPendingKey.delete(sessionId)
        } else {
          if (!LEVELS.includes(hostLevel) || (told.has(sessionId) && hostLevel === levelFor(sessionId))) return
          auto.add(sessionId)
          told.add(sessionId)
          sessionLevels.set(sessionId, hostLevel)
          const interaction = pending.get(sessionId)
          if (interaction !== undefined) armPendingKey.set(sessionId, String(interaction.key))
        }
        saveAuto()
        saveSessionLevels()
        publish()
      }

      async function reconcileHost (sessionId) {
        if (typeof fetch !== 'function' || disposed || detached.has(sessionId) || armWrites.has(sessionId) || armReads.has(sessionId)) return
        const epoch = armEpoch.get(sessionId)
        const read = { provisional: new Set() }
        armReads.set(sessionId, read)
        try {
          const hostLevel = await readHostLevel(sessionId)
          if (disposed || detached.has(sessionId) || epoch !== armEpoch.get(sessionId) || armReads.get(sessionId) !== read) return
          if (told.has(sessionId) && hostLevel !== levelFor(sessionId)) holdPending(sessionId)
          if (hostLevel === undefined) return unconfirm(sessionId)
          if (read.provisional.size && LEVELS.includes(hostLevel)) {
            const ledger = ledgers.get(sessionId)
            const changes = []
            for (const key of read.provisional) {
              const row = ledger.outbox.get(key) ?? ledger.host.get(key)
              if (row && row.level !== hostLevel) changes.push({ ...row, level: hostLevel })
            }
            if (changes.length) queueRecords(sessionId, changes)
          }
          applyHostArm(sessionId, hostLevel)
        } finally { if (armReads.get(sessionId) === read) armReads.delete(sessionId) }
      }

      /** Keep the last confirmed state until the Host acknowledges the change. */
      async function changeArm (ctx, sessionId, target, failureMessage) {
        if (ctx === undefined || disposed || detached.has(sessionId) || armWrites.has(sessionId)) return false
        const epoch = Symbol()
        armEpoch.set(sessionId, epoch)
        armWrites.add(sessionId)
        armReads.delete(sessionId)
        armErrors.delete(sessionId)
        holdPending(sessionId)
        told.delete(sessionId)
        publish()

        let ok = false
        try {
          if (typeof fetch === 'function') {
            const response = await fetch('/api/auto-approve-lite/arm', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId, level: target }),
            })
            if (response.ok) {
              const state = await response.json()
              ok = state?.ok === true && state.level === (target || null)
            }
          } else {
            const session = ctx.sessions?.binding(sessionId)?.session
            const result = await session?.command?.(target ? `/autoapprove on ${target}` : '/autoapprove off')
            ok = result !== undefined && result.ok !== false
          }
        } catch { /* reconcile with the Host below */ }

        if (disposed || armEpoch.get(sessionId) !== epoch) return false
        armWrites.delete(sessionId)
        if (ok) {
          applyHostArm(sessionId, target || null)
        } else {
          armErrors.set(sessionId, failureMessage)
          void reconcileHost(sessionId)
        }
        publish()
        return ok
      }

      function setAuto (sessionId, enabled, ctx) {
        return changeArm(ctx, sessionId, enabled ? level : '', enabled ? '开启失败，请重试' : '关闭失败，请重试')
      }

      function setLevel (next) {
        if (!LEVELS.includes(next) || next === level) return
        level = next
        writeJson(STORE_LEVEL, level)
        publish()
      }

      function setPinned (next) {
        pinned = next
        writeJson(STORE_PINNED, pinned)
        publish()
      }

      function pickTier (sessionId, next, ctx) {
        if (sessionId !== undefined && auto.has(sessionId)) return switchTier(sessionId, next, ctx)
        setLevel(next)
      }

      function sync (ctx) {
        const snapshot = ctx.uiSession.sessionStatus.getSnapshot()
        // The native card may settle before our asynchronous arm check returns.
        // grant() reserves its own answers; handOver skips those and existing rows.
        for (const [id, prior] of pending) {
          if (snapshot.get(id)?.pendingInteraction !== prior) {
            handOver(id, prior)
            pending.delete(id)
          }
        }
        for (const [rawId, status] of snapshot) {
          const sessionId = String(rawId)
          const interaction = status.pendingInteraction
          if (detached.has(sessionId) || !interaction || interaction.kind !== 'approval' || detachedInteractions.has(interaction)) continue
          if (pending.get(sessionId) === interaction) continue
          pending.set(sessionId, interaction)
          // A manual card may resurface after a different pending interaction.
          if (armWrites.has(sessionId) || seen.has(`${sessionId}:${interaction.key}`)) armPendingKey.set(sessionId, String(interaction.key))
          if (auto.has(sessionId) && told.has(sessionId) && interaction.answerable !== false
              && armPendingKey.get(sessionId) !== String(interaction.key) && blockedReasonOf(interaction) === undefined) {
            void answer(sessionId, interaction.key)
          } else {
            if (!told.has(sessionId)) void reconcileHost(sessionId)
            handOver(sessionId, interaction)
          }
        }
        for (const [sessionId, key] of armPendingKey) {
          const interaction = pending.get(sessionId)
          if (interaction === undefined || String(interaction.key) !== key) armPendingKey.delete(sessionId)
        }
        publish()
      }

      function clock (at) {
        try {
          return new Date(at).toLocaleTimeString('zh-CN', { hour12: false })
        } catch (error) {
          return ''
        }
      }

      function dateKey (at) {
        const date = new Date(at)
        const year = date.getFullYear()
        const month = String(date.getMonth() + 1).padStart(2, '0')
        const day = String(date.getDate()).padStart(2, '0')
        return `${year}-${month}-${day}`
      }

      const styles = {
        recordsPage: {
          padding: '14px 16px',
          fontSize: '13px',
          lineHeight: '20px',
          color: 'inherit',
        },
        recordCard: {
          marginBottom: '8px',
          padding: '10px 12px',
          borderRadius: '12px',
          border: '1px solid rgba(125,125,125,0.16)',
          background: 'rgba(125,125,125,0.07)',
        },
        card: {
          pointerEvents: 'auto',
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          padding: '3px 5px 3px 9px',
          borderRadius: '999px',
          fontSize: '12px',
          fontWeight: 600,
          lineHeight: '18px',
          whiteSpace: 'nowrap',
          cursor: 'pointer',
          userSelect: 'none',
          color: 'inherit',
          border: '1px solid rgba(34,197,94,0.55)',
          background: 'rgba(34,197,94,0.16)',
        },
        warn: {
          border: '1px solid rgba(245,158,11,0.65)',
          background: 'linear-gradient(135deg, rgba(245,158,11,0.26), rgba(245,158,11,0.12))',
        },
        button: {
          border: 'none',
          background: 'rgba(255,255,255,0.10)',
          color: 'inherit',
          cursor: 'pointer',
          font: 'inherit',
          fontSize: '14px',
          padding: '5px 11px',
          borderRadius: '10px',
        },
        check: {
          fontWeight: 800,
          letterSpacing: '-2px',
          marginRight: '4px',
          color: 'rgb(34,197,94)',
        },
        muted: { color: 'rgb(148,163,184)' },
        row: {
          display: 'flex',
          flexWrap: 'nowrap',
          gap: '8px',
          padding: '3px 0',
          whiteSpace: 'nowrap',
          alignItems: 'baseline',
          minWidth: 0,
        },
        time: { color: 'rgb(148,163,184)', fontVariantNumeric: 'tabular-nums', flex: '0 0 auto' },
        tool: { fontWeight: 600, flex: '0 0 auto', maxWidth: '34%', overflow: 'hidden', textOverflow: 'ellipsis' },
        note: {
          color: 'rgb(148,163,184)',
          flex: '1 1 auto',
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        },
        tag: {
          fontSize: '11px',
          fontWeight: 700,
          padding: '0 6px',
          borderRadius: '999px',
          flex: '0 0 auto',
        },
        autoTag: { background: 'rgba(34,197,94,0.22)', color: 'rgb(74,222,128)' },
        manualTag: { background: 'rgba(245,158,11,0.22)', color: 'rgb(251,191,36)' },
      }

      /** Squash a long reason into a short pill label. */
      function shortText (text, max) {
        const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
        return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
      }

      function tierBusy (sessionId) {
        return armWrites.has(sessionId) || (auto.has(sessionId) && !told.has(sessionId))
      }

      function armFeedback (sessionId, compact = true) {
        if (armWrites.has(sessionId)) {
          return h('span', { role: 'status', title: '正在同步…' }, compact ? '…' : '正在同步…')
        }
        const error = armErrors.get(sessionId)
        if (!error) return null
        if (auto.has(sessionId) && !told.has(sessionId)) {
          return h('button', {
            type: 'button', style: { ...styles.button, padding: '2px 5px' },
            title: error, 'aria-label': `${error}。重新读取当前档位`,
            onClick: () => void reconcileHost(sessionId),
          }, compact ? '重试' : '重新读取当前档位')
        }
        return h('span', { role: 'status', title: error, 'aria-label': error }, compact ? '⚠' : error)
      }

      function tierSelect (sessionId, ctx) {
        return h('select', {
          'aria-label': '自动审批档位',
          title: auto.has(sessionId) ? '当前对话档位' : '下次开启档位',
          value: auto.has(sessionId) ? levelFor(sessionId) : level,
          disabled: tierBusy(sessionId),
          onChange: event => void pickTier(sessionId, event.target.value, ctx),
          style: {
            font: 'inherit', color: 'inherit', cursor: 'pointer', padding: '2px 4px',
            border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '8px',
            background: 'var(--dsw-alias-bg-layer-2)',
          },
        }, LEVELS.map(id => h('option', { key: id, value: id }, LEVEL_NAME[id])))
      }

      function pinButton () {
        return h('button', {
          type: 'button', 'aria-label': '置顶自动审批胶囊', 'aria-pressed': pinned,
          title: pinned ? '取消置顶' : '置顶胶囊',
          onClick: () => setPinned(!pinned),
          style: {
            ...styles.button, display: 'inline-grid', placeItems: 'center',
            padding: 0, width: '24px', height: '24px',
            background: pinned ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
          },
        }, h('svg', {
          width: 14, height: 14, viewBox: '0 0 24 24', 'aria-hidden': true,
          fill: pinned ? 'currentColor' : 'none', stroke: 'currentColor', strokeWidth: 1.6,
          strokeLinecap: 'round', strokeLinejoin: 'round',
        }, h('path', { d: 'M8 4h8l-1 6 3 3v2H6v-2l3-3-1-6zM12 15v6' })))
      }

      function Pill (props) {
        React.useSyncExternalStore(subscribe, () => view)
        // The Host publishes this slot per conversation, so the chip exists only
        // inside the conversation it belongs to — switching conversations (or
        // views) unmounts it instead of leaving a global card behind.
        const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : undefined
        if (sessionId === undefined || detached.has(sessionId)) return null
        const armed = auto.has(sessionId)
        const interaction = pending.get(sessionId)
        const held = interaction === undefined ? undefined : blockedReasonOf(interaction)
        const promptKey = interaction === undefined || armed || held !== undefined ? undefined : `${sessionId}:${interaction.key}`
        // A tier-blocked prompt is already on the shipped approval card; don't ask twice.
        const prompt = promptKey !== undefined && !dismissed.has(promptKey)
        if (!armed && !prompt && !pinned && !armWrites.has(sessionId) && !armErrors.has(sessionId)) return null
        const busy = tierBusy(sessionId)
        const feedback = armFeedback(sessionId)
        const unconfirmed = armed && !told.has(sessionId) && !armWrites.has(sessionId)
        const manual = interaction && armPendingKey.get(sessionId) === String(interaction.key) && !answered.has(`${sessionId}:${interaction.key}`)
        const raiseTarget = held === undefined ? undefined : raiseTargetFor(interaction)
        const canRaise = raiseTarget !== undefined && LEVELS.indexOf(raiseTarget) > LEVELS.indexOf(levelFor(sessionId))

        const flashText = flash !== undefined && flash.sessionId === sessionId && Date.now() < flash.until
          ? flash.toolName
          : undefined

        const card = armed
          ? h('div', {
            'data-auto-approve-pill': '',
            style: held === undefined && !unconfirmed ? styles.card : { ...styles.card, ...styles.warn },
            title: held,
          },
            h('style', null, PILL_CSS),
            h('span', { className: 'auto-approve-state' },
              held === undefined
                ? (unconfirmed ? null : h('span', { style: styles.check }, '✓✓'))
                : h('span', { style: { fontWeight: 800, marginRight: '6px', color: 'rgb(245,158,11)' } }, BLOCK_MARK),
              held !== undefined ? `拦下 · ${shortText(held, 14)}`
                : unconfirmed ? message('档位未确认，需手动审批', 'Tier unconfirmed. Review manually.')
                  : flashText === undefined || manual ? '自动审批中' : `已自动放行 ${flashText}`,
              held === undefined && manual && !unconfirmed ? message(' · 本次仍需确认', ' · Review this request manually') : null),
            held === undefined ? null : h('button', {
              style: { ...styles.button, fontWeight: 700 },
              title: '只放行这一次：档位不变，以后同类操作还会问你',
              onClick: () => allowOnce(sessionId, interaction),
            }, '这次'),
            canRaise ? h('button', {
              type: 'button', disabled: busy,
              style: { ...styles.button, fontWeight: 700, background: 'rgba(245,158,11,0.35)' },
              title: '升档并放行当前审批',
              onClick: () => raiseTier(sessionId, raiseTarget, props.ctx, interaction),
            }, `升到${LEVEL_NAME[raiseTarget]}`) : null,
            tierSelect(sessionId, props.ctx),
            feedback,
            pinButton(),
            h('button', {
              type: 'button', style: styles.button, disabled: armWrites.has(sessionId),
              'aria-label': '关闭当前对话的自动审批',
              title: '取消自动审批（只影响这条对话）',
              onClick: async () => {
                if (await setAuto(sessionId, false, props.ctx) && interaction !== undefined) {
                  dismissed.add(`${sessionId}:${interaction.key}`)
                  publish()
                }
              },
            }, '✕'))
          : h('div', {
            'data-auto-approve-pill': '',
            style: prompt ? { ...styles.card, ...styles.warn } : {
              ...styles.card, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)',
            },
          },
            h('style', null, PILL_CSS),
            h('span', { className: 'auto-approve-state' }, prompt ? '要不要自动审批？' : '自动审批未开启'),
            tierSelect(sessionId, props.ctx),
            prompt ? h('button', {
              type: 'button', style: styles.button,
              title: '只放行这一次：档位不变，以后同类操作还会问你',
              onClick: () => allowOnce(sessionId, interaction),
            }, '只这一次') : null,
            h('button', {
              type: 'button', disabled: busy,
              style: prompt ? { ...styles.button, fontWeight: 700, background: 'rgba(245,158,11,0.35)' } : styles.button,
              title: `按${LEVEL_NAME[level]}自动放行这条对话后续调用`,
              onClick: () => setAuto(sessionId, true, props.ctx),
            }, '开启自动审批'),
            feedback,
            pinButton(),
            prompt ? h('button', {
              type: 'button', style: { ...styles.button, padding: '2px 7px' },
              'aria-label': '关闭这次自动审批提示',
              title: '关闭这次提示',
              onClick: () => {
                dismissed.add(promptKey)
                publish()
              },
            }, '✕') : null)

        return card
      }

      const calendarButton = {
        font: 'inherit', color: 'inherit', cursor: 'pointer', background: 'transparent',
        border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px', padding: '4px 8px',
      }

      function dateRangeLabel (start, end) {
        return start === end ? start : `${start} 至 ${end}`
      }

      function renderRecordsCalendar ({ date, draft }, { start, end, activeDay, moveMonth, focusDay, pickDay, cancel }) {
        const year = date.getFullYear()
        const monthIndex = date.getMonth()
        const activeDate = dateKey(date)
        const offset = (new Date(year, monthIndex, 1).getDay() + 6) % 7
        const count = new Date(year, monthIndex + 1, 0).getDate()
        const today = dateKey(Date.now())
        const days = Array.from({ length: offset + count }, (_, index) => {
          const day = index - offset + 1
          if (day < 1) return h('span', { key: `pad-${index}`, 'aria-hidden': true })
          const key = dateKey(new Date(year, monthIndex, day))
          const selected = draft ? key === draft : start <= key && key <= end
          const endpoint = selected && (draft || key === start || key === end)
          return h('button', {
            key, type: 'button', 'aria-label': key, 'aria-pressed': selected,
            'aria-current': key === today ? 'date' : undefined,
            tabIndex: key === activeDate ? 0 : -1,
            ref: key === activeDate ? activeDay : undefined,
            onClick: () => pickDay(key, day),
            onKeyDown: (event) => {
              const shift = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key]
              if (typeof shift !== 'number') return
              event.preventDefault()
              event.stopPropagation()
              focusDay(new Date(year, monthIndex, day + shift))
            },
            style: {
              ...calendarButton, minHeight: '30px', padding: '2px',
              borderColor: endpoint || key === today ? 'currentColor' : 'transparent',
              background: selected ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
              fontWeight: endpoint || key === today ? 700 : 400,
            },
          }, day)
        })
        return h('div', {
          role: 'group', 'aria-label': '选择审批记录日期范围', onKeyDown: (event) => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            cancel()
          },
          style: {
            width: 'min(100%, 290px)', boxSizing: 'border-box', marginBottom: '10px',
            padding: '8px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)',
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
          h('button', { type: 'button', 'aria-label': '上个月', onClick: () => moveMonth(-1), style: calendarButton }, '‹'),
          h('strong', { 'aria-live': 'polite' }, `${year}年${monthIndex + 1}月`),
          h('button', { type: 'button', 'aria-label': '下个月', onClick: () => moveMonth(1), style: calendarButton }, '›')),
        h('div', { role: 'status', style: { margin: '6px 0' } },
          draft ? `已选 ${draft}，请选择结束日期。` : '先选开始日期，再选结束日期。同一天点两次即可。'),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: '2px', textAlign: 'center' } },
          ...['一', '二', '三', '四', '五', '六', '日'].map(day => h('span', { key: day, title: `星期${day}` }, day)), ...days))
      }

      /** The conversation tab: every approval of this conversation, newest first. */
      function RecordsView (props) {
        React.useSyncExternalStore(subscribe, () => view)
        const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
        const [{ start, end }, setRange] = React.useState(() => {
          const today = dateKey(Date.now())
          return { start: today, end: today }
        })
        const [calendar, setCalendar] = React.useState(null)
        const trigger = React.useRef(null)
        const activeDay = React.useRef(null)
        const shouldFocusDay = React.useRef(false)
        React.useEffect(() => {
          if (calendar && shouldFocusDay.current) {
            shouldFocusDay.current = false
            activeDay.current?.focus()
          }
        }, [calendar])

        function closeCalendar () {
          shouldFocusDay.current = false
          setCalendar(null)
          trigger.current?.focus()
        }

        function toggleCalendar () {
          if (calendar) return closeCalendar()
          shouldFocusDay.current = true
          setCalendar({ date: new Date(`${start}T12:00:00`), draft: null })
        }

        function moveMonth (delta) {
          const year = calendar.date.getFullYear()
          const month = calendar.date.getMonth() + delta
          const day = Math.min(calendar.date.getDate(), new Date(year, month + 1, 0).getDate())
          setCalendar({ ...calendar, date: new Date(year, month, day) })
        }

        function focusDay (date) {
          shouldFocusDay.current = true
          setCalendar({ ...calendar, date })
        }

        function pickDay (key, day) {
          if (!calendar.draft) {
            const date = new Date(calendar.date.getFullYear(), calendar.date.getMonth(), day)
            setCalendar({ date, draft: key })
            return
          }
          const [first, last] = [calendar.draft, key].sort()
          setRange({ start: first, end: last })
          closeCalendar()
        }

        const rangeLabel = dateRangeLabel(start, end)
        const allRecords = sessionId === '' ? [] : recordsOf(sessionId)
        const list = allRecords.filter(entry => {
          const day = dateKey(entry.at)
          return start <= day && day <= end
        })
        const autoCount = list.filter(entry => entry.decision === 'auto').length
        React.useEffect(() => { refreshRecords(sessionId) }, [sessionId])
        const ledger = ledgers.get(sessionId)
        const recordsStatus = ledger?.outboxSaveFailed && ledger?.outbox.size
          ? '审批记录保存失败，刷新页面可能丢失未保存的记录。'
          : ledger?.writeFailed ? '审批记录尚未保存到本地文件，将在再次打开时重试。'
            : ledger?.readFailed ? '读取本地审批记录失败，请重新打开后重试。' : ''
        // Entering this tab inherits the scroll position of the chat view, which
        // can leave the newest record off screen. Scroll this tab to its top once,
        // on mount only: later renders must not move the list.
        React.useEffect(() => {
          if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return
          let node = document.querySelector('[data-auto-approve-records="1"]')
          while (node !== null && node !== undefined) {
            const scrolls = typeof node.scrollHeight === 'number' && typeof node.clientHeight === 'number' && node.scrollHeight > node.clientHeight + 4
            if (scrolls) { node.scrollTop = 0; return }
            node = node.parentElement
          }
        }, [])
        const manualCount = list.length - autoCount
        const row = (entry, index) => h('div', {
          key: `${entry.at}-${index}`,
          style: styles.recordCard,
        },
        h('div', { style: styles.row },
          h('span', { style: styles.time }, start === end ? clock(entry.at) : `${dateKey(entry.at)} ${clock(entry.at)}`),
          h('span', { style: { ...styles.tag, ...(entry.decision === 'auto' ? styles.autoTag : styles.manualTag) } }, entry.decision === 'auto' ? '自动' : '手动'),
          h('span', { style: styles.tool }, entry.tool),
          h('span', { style: { ...styles.badge, fontSize: '11px' } }, LEVEL_NAME[entry.level] ?? ''),
          h('span', { style: styles.note, title: entry.note ?? '' }, entry.note ?? '')),
        entry.command !== undefined && entry.command !== ''
          ? h('pre', {
            style: {
              margin: '6px 0 0', padding: '6px 8px', fontSize: '12px', lineHeight: '18px',
              whiteSpace: 'pre-wrap', wordBreak: 'break-all', borderRadius: '8px',
              background: 'rgba(125,125,125,0.12)', fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
            },
          }, entry.command)
          : h('div', { style: { ...styles.muted, fontSize: '11px', marginTop: '4px' } }, '（这条记录还没拿到命令行）'))
        return h('div', { 'data-auto-approve-records': '1', style: styles.recordsPage },
          typeof document === 'undefined'
            ? null
            : h('style', { key: 'records-scrollbar', 'data-auto-approve-records-style': '1' }, RECORDS_SCROLLBAR_CSS),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '8px' } },
            h('span', { style: { fontWeight: 700, fontSize: '15px' } }, '审批记录'),
            h('button', {
              type: 'button', ref: trigger, onClick: toggleCalendar,
              'aria-expanded': calendar !== null, style: calendarButton,
            }, `日期范围 ${rangeLabel}`),
            h('span', { style: styles.muted }, `共 ${list.length} 条 · 自动 ${autoCount} · 手动 ${manualCount}`)),
          calendar ? renderRecordsCalendar(calendar, { start, end, activeDay, moveMonth, focusDay, pickDay, cancel: closeCalendar }) : null,
          h('div', { style: { ...styles.muted, marginBottom: '12px' } },
            sessionId === '' ? '没有当前对话。' : '自动 = 插件按档位直接放行，手动 = 需要你确认。'),
          recordsStatus ? h('div', { role: 'alert', style: styles.muted }, recordsStatus) : null,
          list.length === 0
            ? h('div', { style: styles.muted }, `${rangeLabel} 没有审批记录。`)
            : list.map(row))
      }

      /** Settings → 自定义规则: globs layered on top of the built-in table. */
      function RulesEditor () {
        const [allow, setAllow] = React.useState('')
        const [ask, setAsk] = React.useState('')
        const [status, setStatus] = React.useState('')
        const [loaded, setLoaded] = React.useState(false)
        const saving = React.useRef(false)
        React.useEffect(() => {
          let active = true
          const load = async () => {
            try {
              const response = await fetch('/api/auto-approve-lite/rules')
              const body = response.ok ? await response.json() : undefined
              const valid = list => Array.isArray(list) && list.every(one => typeof one === 'string')
              if (body?.ok !== true || !valid(body.allow) || !valid(body.ask)) throw new Error('invalid rules response')
              if (!active) return
              setAllow(body.allow.join('\n'))
              setAsk(body.ask.join('\n'))
              setLoaded(true)
            } catch {
              if (active) setStatus('读取规则失败，请重新打开设置后重试。')
            }
          }
          void load()
          return () => { active = false }
        }, [])
        const save = async () => {
          if (!loaded || saving.current) return
          const lines = text => text.split('\n').map(one => one.trim()).filter(Boolean)
          const body = { allow: lines(allow), ask: lines(ask) }
          if (body.ask.length > 200 || body.allow.length > 200) {
            setStatus('每类规则最多 200 条，未保存。请减少后重试。')
            return
          }
          saving.current = true
          setStatus('保存中…')
          try {
            const response = await fetch('/api/auto-approve-lite/rules', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            })
            const result = response.ok ? await response.json() : undefined
            setStatus(result?.ok === true ? '已保存，立即生效。' : message('保存失败，请重试。', 'Save failed. Try again.'))
          } catch {
            setStatus('保存失败。')
          } finally {
            saving.current = false
          }
        }
        const disabled = !loaded || status === '保存中…'
        const edit = setter => event => {
          if (!loaded || saving.current) return
          setter(event.target.value)
          setStatus(message('有未保存的更改。', 'Unsaved changes.'))
        }
        const area = {
          width: '100%', minHeight: '64px', font: 'inherit', fontSize: '12px', lineHeight: '17px',
          padding: '8px 10px', borderRadius: '10px', color: 'inherit', boxSizing: 'border-box',
          background: 'rgba(125,125,125,0.10)', resize: 'vertical',
          border: '1px solid var(--dsw-alias-border-l2, rgba(125,125,125,0.35))',
        }
        return h('div', { style: { marginTop: '18px', paddingTop: '14px', borderTop: '1px solid rgba(125,125,125,0.2)' } },
          h('div', { style: { fontWeight: 700, marginBottom: '4px' } }, '自定义规则'),
          h('div', { style: { ...styles.muted, fontSize: '12px', lineHeight: '18px', marginBottom: '8px' } },
            '每类最多 200 条，每行一条，支持 * 与 ? 通配。命令行工具匹配整条命令，文件工具匹配「工具名 + 路径」。低、中档强制确认优先；高档忽略自定义规则。强制放行可覆盖普通档位限制，但不能跳过低、中档对已识别的破坏性命令和敏感路径读取的确认。'),
          h('div', { style: { ...styles.muted, fontSize: '12px', marginBottom: '4px' } }, '强制确认（每次都问）'),
          h('textarea', {
            value: ask,
            disabled, 'aria-label': message('强制确认', 'Always ask'),
            placeholder: '例如：git push *\n*deploy*',
            onChange: edit(setAsk),
            style: area,
            spellCheck: false,
          }),
          h('div', { style: { ...styles.muted, fontSize: '12px', margin: '10px 0 4px' } }, '强制放行（不覆盖上述保护）'),
          h('textarea', {
            value: allow,
            disabled, 'aria-label': message('强制放行', 'Always allow'),
            placeholder: '例如：npm test\nnode scripts/*.js',
            onChange: edit(setAllow),
            style: area,
            spellCheck: false,
          }),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '8px' } },
            h('button', { type: 'button', style: { ...styles.button, fontWeight: 700 }, disabled, onClick: save }, '保存规则'),
            h('span', { role: 'status', style: { ...styles.muted, fontSize: '12px' } }, status || (loaded ? '' : '读取中…'))))
      }

      const storageUses = { armed: '会话自动审批状态', rules: '审批规则', debug: '调试日志', records: '审批记录' }

      /** Read the Host's resolved paths only while the settings page is open. */
      function StoragePaths () {
        const [paths, setPaths] = React.useState(null)
        const [failed, setFailed] = React.useState(false)
        const [attempt, setAttempt] = React.useState(0)
        const [notice, setNotice] = React.useState('')
        React.useEffect(() => {
          let active = true
          async function load () {
            try {
              const response = await fetch('/api/auto-approve-lite/storage', { cache: 'no-store' })
              const body = response.ok ? await response.json() : undefined
              const directories = body?.directories
              const valid = Array.isArray(directories) && directories.length > 0 && directories.every(dir =>
                typeof dir?.path === 'string' && dir.path.trim() && Array.isArray(dir.files) && dir.files.length > 0 &&
                dir.files.every(file => Object.hasOwn(storageUses, file?.kind) && typeof file.name === 'string' && file.name.trim()))
              if (body?.ok !== true || !valid) throw new Error('invalid storage paths')
              if (active) setPaths(directories)
            } catch {
              if (active) setFailed(true)
            }
          }
          void load()
          return () => { active = false }
        }, [attempt])
        function pathField ({ path: value, files }) {
          const label = `${files.map(file => storageUses[file.kind]).join('、')}目录`
          return h('div', { key: value, style: { marginTop: '8px' } },
            h('div', null, label),
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
              h('input', {
                type: 'text', 'aria-label': label, value, readOnly: true,
                onFocus: event => event.currentTarget.select(),
                style: { flex: '1 1 16em', minWidth: 0, font: 'inherit', color: 'inherit', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px', padding: '4px 8px' },
              }),
              h('button', { type: 'button', style: calendarButton, 'aria-label': `复制${label}`, onClick: async () => {
                try {
                  await root.navigator.clipboard.writeText(value)
                  setNotice(`已复制${label}。`)
                } catch {
                  setNotice(`无法访问剪贴板。请选中${label}，使用系统复制快捷键。`)
                }
              } }, '复制')),
            h('ul', { style: { paddingInlineStart: '1.5em', overflowWrap: 'anywhere' } }, files.map(file =>
              h('li', { key: file.kind }, h('code', null, file.name), ` — ${storageUses[file.kind]}`,
                file.kind === 'records' ? '。每个会话一个文件，文件名中的哈希是 64 位十六进制字符串。写入中断可能留下 <会话哈希>.json.<UUID>.tmp。' : null))))
        }
        return h('section', { 'aria-label': '存储位置', style: { marginTop: '18px', paddingTop: '14px', borderTop: '1px solid var(--dsw-alias-border-l2)' } },
          h('h3', { style: { fontSize: 'inherit', margin: 0 } }, '存储位置'),
          failed ? h('div', null, h('p', { role: 'alert' }, '读取宿主目录失败。'),
            h('button', { type: 'button', style: calendarButton, onClick: () => { setFailed(false); setAttempt(n => n + 1) } }, '重新读取目录')) : null,
          !failed && !paths ? h('p', { role: 'status' }, '正在读取宿主目录…') : null,
          paths ? paths.map(pathField) : null,
          h('div', { role: 'status' }, notice),
          h('h4', null, '手动清理'),
          h('ol', { style: { paddingInlineStart: '1.5em' } },
            h('li', null, '先复制并记下目录。如需保留历史，请先确认当前站点的旧记录和待保存副本都已写入宿主的审批记录文件。'),
            h('li', null, '停用或卸载插件后，按需删除上面列出的本插件文件。想保留历史就留下审批记录文件。日志或临时文件可能尚未生成。'),
            h('li', null, '在浏览器开发者工具中打开当前网址的 localStorage，只删除键名以 ', h('code', null, 'dsh-auto-approve-lite/'), ' 开头的项。不同端口的存储相互独立。')))

      }

      /** Settings and the header share the tier picker for the focused conversation. */
      function Section ({ ctx }) {
        React.useSyncExternalStore(subscribe, () => view)
        const sessionId = currentId
        const armed = auto.has(sessionId)
        const selected = armed ? levelFor(sessionId) : level
        const feedback = armFeedback(sessionId, false)
        const option = (id) => {
          const active = selected === id
          return h('button', {
            key: id, type: 'button', 'aria-pressed': active, disabled: tierBusy(sessionId),
            onClick: () => void pickTier(sessionId, id, ctx),
            style: {
              display: 'block',
              width: '100%',
              textAlign: 'left',
              cursor: 'pointer',
              font: 'inherit',
              color: 'inherit',
              padding: '10px 12px',
              marginBottom: '8px',
              borderRadius: '12px',
              lineHeight: '20px',
              border: active ? '1px solid rgba(34,197,94,0.75)' : '1px solid var(--dsw-alias-border-l2, rgba(125,125,125,0.35))',
              background: active ? 'rgba(34,197,94,0.16)' : 'transparent',
            },
          },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700 } },
            h('span', { style: { color: active ? 'rgb(34,197,94)' : 'inherit' } }, active ? '●' : '○'),
            h('span', null, `${LEVEL_NAME[id]} · ${LEVEL_TITLE[id]}`)),
          h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', marginTop: '4px' } }, LEVEL_ABOUT[id]))
        }

        return h('div', { style: { padding: '4px 2px 12px' } },
          h('div', { style: { fontWeight: 700, fontSize: '15px', marginBottom: '6px' } }, '自动审批'),
          h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px', marginBottom: '12px' } },
            '在对话标题栏点「开启自动审批」后，后续调用按档位处理。正在等待的审批可单次放行，也可在胶囊提供「升档」按钮时升档并处理当前这条。置顶后，关闭自动审批时仍会显示胶囊。'),
          h('div', { style: { fontWeight: 600, marginBottom: '6px' } }, armed ? '当前对话档位' : '下次开启档位'),
          LEVELS.map(option),
          feedback ? h('div', null, feedback) : null,
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '10px' } },
            h('input', { type: 'checkbox', checked: pinned, onChange: event => setPinned(event.target.checked) }),
            '置顶自动审批胶囊'),
          h(RulesEditor),
          h(StoragePaths))
      }

      function apply (ctx) {
        const source = ctx.uiSession.adapter.current
        currentId = source.getSnapshot().key
        let currentStatus = ctx.uiSession.sessionStatus.getSnapshot().get(currentId)
        const offCurrent = source.subscribe(() => {
          const next = source.getSnapshot().key
          if (next === currentId) return
          currentId = next
          currentStatus = ctx.uiSession.sessionStatus.getSnapshot().get(next)
          if (next !== undefined) {
            void reconcileHost(next)
            refreshRecords(next)
          }
          publish()
        })
        const offStatus = ctx.uiSession.sessionStatus.subscribe(() => {
          sync(ctx)
          const status = ctx.uiSession.sessionStatus.getSnapshot().get(currentId)
          // DSH rebuilds every status object when any session changes.
          const changed = status?.running !== currentStatus?.running || status?.completionUnread !== currentStatus?.completionUnread
            || status?.pendingInteraction !== currentStatus?.pendingInteraction
          if (changed && currentId !== undefined && !pending.has(currentId)) void reconcileHost(currentId)
          currentStatus = status
        })
        const offSessions = subscribeSessions(ctx)
        ctx.effect(() => () => {
          disposed = true
          if (flashTimer !== undefined) clearTimeout(flashTimer)
          offCurrent()
          offStatus()
          offSessions()
        })
        loadStoredRecords()
        sync(ctx)
        if (currentId !== undefined) {
          void reconcileHost(currentId)
          refreshRecords(currentId)
        }
        for (const sessionId of auto) if (!told.has(sessionId)) void reconcileHost(sessionId)
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register(
          {
            name: 'conversation.session.header.actions',
            id: 'auto-approve-lite',
            order: 100,
            inject: (sessionId) => ({ sessionId }),
          },
          (props) => h(Pill, { ...props, ctx }),
        ))
        ctx.slots.inject('settings.section', () => ctx.slots.register(
          { name: 'settings.section', id: 'auto-approve', order: 60, label: '自动审批' },
          (props) => h(Section, { ...props, ctx }),
        ))
        ctx.slots.inject('conversation.view', () => ctx.slots.register(
          { name: 'conversation.view', id: 'auto-approve-log', order: 32, label: () => '审批记录' },
          RecordsView,
        ))
      }

      apply(ctx)
    }
  }
})()
