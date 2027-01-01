// Harness: load the client bundle against stubs and drive the header chip, the
// record tab, and the settings page.
const fs = require('fs')
const vm = require('vm')
const path = require('path').join(__dirname, '..', 'lib', 'client.js')
const code = fs.readFileSync(path, 'utf8')

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const reply = (body) => ({ ok: true, json: async () => body })
const failure = { ok: false, json: async () => ({ ok: false }) }
const LEGACY = 'dsh-auto-approve-lite/records/v1'
const OUTBOX = 'dsh-auto-approve-lite/records-outbox/v1'
const RECORDS = '/api/auto-approve-lite/records'
const row = (key, fields) => ({ at: Date.now(), key, decision: 'manual', tool: 'bash', level: 'medium', note: '', ...fields })

function deferred () {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function makeContext (seed, failing = false, intercept, hostRecords = new Map(), splitStatus = false) {
  const storage = seed instanceof Map ? seed : new Map()
  if (seed && !(seed instanceof Map)) for (const key of Object.keys(seed)) storage.set(key, String(seed[key]))
  const status = new Map()
  const statusListeners = new Set()
  const current = { key: 's1' }
  const currentListeners = new Set()
  const commands = []
  const answers = []
  const registered = []
  const removals = []
  const posts = []
  // The harness mounts one instance of each component. Keep each component's hooks
  // separate so the records tab and settings cannot read each other's state.
  const hooks = new Map()
  let currentHooks
  let failRecordWrites = false
  const hostArmed = new Map()
  if (seed && seed.__hostArmed) for (const [id, level] of Object.entries(seed.__hostArmed)) hostArmed.set(id, level)

  const React = {
    createElement: (type, props, ...children) => {
      if (typeof type !== 'function') return { type, props: props || {}, children }
      if (!hooks.has(type)) hooks.set(type, { values: [], effects: [] })
      return { type: () => {
        const parent = currentHooks
        currentHooks = { ...hooks.get(type), hookCursor: 0, effectCursor: 0 }
        try { return type(props || {}) } finally { currentHooks = parent }
      }, props: props || {}, children }
    },
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    useEffect: (fn, dependencies) => {
      const index = currentHooks.effectCursor++
      const effects = currentHooks.effects
      const previous = effects[index]
      if (previous && dependencies.every((value, i) => value === previous.dependencies[i])) return
      previous?.dispose?.()
      effects[index] = { dependencies, dispose: fn() }
    },
    useRef: (initial) => React.useState(() => ({ current: initial }))[0],
    useState: (initial) => {
      const index = currentHooks.hookCursor++
      const values = currentHooks.values
      if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial
      return [values[index], (next) => { values[index] = typeof next === 'function' ? next(values[index]) : next }]
    },
  }

  let activeKey = undefined
  const slots = {
    inject: (key, factory) => {
      activeKey = key
      factory()
      activeKey = undefined
    },
    register: (options, Component) => {
      const entry = { key: activeKey, options, Component }
      registered.push(entry)
      return entry
    },
  }

  const ctx = {
    slots,
    sessions: { binding: (id) => ({ session: { command: async (line) => { commands.push([id, line]); return { ok: true, value: { matched: true } } } } }) },
    uiSession: {
      adapter: {
        current: {
          getSnapshot: () => current,
          subscribe: (fn) => { currentListeners.add(fn); return () => currentListeners.delete(fn) },
        },
      },
      sessionStatus: {
        getSnapshot: () => status,
        subscribe: (fn) => { statusListeners.add(fn); return () => statusListeners.delete(fn) },
      },
    },
    effect: (fn) => { fn() },
    remote: {
      $on: (event, fn) => { removals.push({ event, fn }); return () => {} },
    },
  }

  const window = {
    navigator: {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => {
        if (failRecordWrites && k === OUTBOX) throw new Error('quota exceeded')
        storage.set(k, String(v))
      },
      removeItem: (k) => storage.delete(k),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    innerWidth: 1200,
    innerHeight: 800,
  }

  // The page arms through the Host route, not through the composer command.
  const fetch = async (url, init) => {
    const body = init && init.body !== undefined ? JSON.parse(init.body) : undefined
    const request = { url: String(url), body }
    posts.push(request)
    const override = intercept?.(request)
    if (override !== undefined) return override
    if (String(url).includes('/api/auto-approve-lite/arm')) {
      if (failing) return { ok: false, json: async () => ({ ok: false }) }
      if (body) {
        if (body.level) hostArmed.set(body.sessionId, body.level)
        else hostArmed.delete(body.sessionId)
      }
      const sessionId = body?.sessionId ?? new URL(url, 'http://local').searchParams.get('sessionId')
      return { ok: true, json: async () => ({ ok: true, level: hostArmed.get(sessionId) ?? null }) }
    }
    if (String(url).startsWith(RECORDS)) {
      const sessionId = body?.sessionId ?? new URL(url, 'http://local').searchParams.get('sessionId')
      const rows = hostRecords.get(sessionId) ?? new Map()
      if (body) {
        for (const entry of body.entries) {
          if (!body.migration || !rows.has(entry.key)) rows.set(entry.key, entry)
        }
        hostRecords.set(sessionId, rows)
        return reply({ ok: true })
      }
      return reply({ ok: true, entries: [...rows.values()] })
    }
    if (String(url).includes('/api/auto-approve-lite/journal')) return reply({ ok: true, entries: [] })
    return failure
  }

  let loaded
  window.__ModuleLoader__ = { load: (def) => { loaded = def } }

  const sandbox = { window, console, setTimeout, clearTimeout, JSON, Date, Math, String, Array, Object, Map, Set, URL, encodeURIComponent, fetch }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(code, sandbox, { filename: 'client.js' })
  const mod = loaded.factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected require ' + name)
  })
  let mountStatus
  if (splitStatus) {
    // Cordis exposes this service only to a context that declared the subservice.
    const { adapter, sessionStatus } = ctx.uiSession
    ctx.uiSession = Object.create({
      get sessionStatus () { throw new Error('sessionStatus read before injection') },
    })
    ctx.uiSession.adapter = adapter
    ctx.inject = (keys, mount) => {
      if (!keys.includes('uiSession.sessionStatus')) throw new Error('missing status dependency')
      mountStatus = () => {
        let dispose
        mount({ ...ctx, uiSession: { adapter, sessionStatus }, effect: fn => { dispose = fn() } })
        return dispose
      }
    }
  }
  mod.apply(ctx)

  return {
    storage, status, statusListeners, current, commands, answers, registered, ctx, posts, hostArmed, navigator: window.navigator,
    mountStatus,
    renderRecords (sessionId) {
      return React.createElement(entryFor(this, 'conversation.view').Component, { sessionId }).type()
    },
    renderSettings () {
      return flatten(entryFor(this, 'settings.section').Component({}))
    },
    unmount () {
      for (const { effects } of hooks.values()) for (const effect of effects) effect.dispose?.()
      hooks.clear()
    },
    failRecordWrites (fail) { failRecordWrites = fail },
    select (sessionId) {
      current.key = sessionId
      for (const fn of currentListeners) fn()
    },
    arms: () => posts.filter((one) => one.url.includes('/arm') && one.body !== undefined).map((one) => one.body),
    setPending (sessionId, interaction) {
      status.set(sessionId, { running: true, pendingInteraction: interaction, completionUnread: false })
      for (const fn of [...statusListeners]) fn()
    },
    clearPending (sessionId) {
      status.set(sessionId, { running: true, pendingInteraction: undefined, completionUnread: false })
      for (const fn of [...statusListeners]) fn()
    },
    records (sessionId) {
      return [...(hostRecords.get(sessionId)?.values() ?? [])].reverse().sort((a, b) => b.at - a.at)
    },
    stored (key, sessionId) {
      return JSON.parse(storage.get(key) ?? '{}')[sessionId] ?? []
    },
    emitRemoved (sessionId) {
      for (const entry of removals) if (entry.event === 'api-session/removed') entry.fn(sessionId)
    },
    emitAdded (sessionId) {
      for (const entry of removals) if (entry.event === 'api-session/added') entry.fn({ sessionId })
    },
  }
}

const entryFor = (h, key) => h.registered.find((entry) => entry.key === key)

/** The header chip, rendered for one conversation (as the Host would). */
function chip (h, sessionId = 's1') {
  const entry = entryFor(h, 'conversation.session.header.actions')
  return entry === undefined ? undefined : entry.Component({ sessionId, ctx: h.ctx })
}

function flatten (node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (Array.isArray(node)) { for (const child of node) flatten(child, out); return out }
  if (typeof node !== 'object') return out
  if (typeof node.type === 'function') return flatten(node.type(node.props), out)
  out.push(node)
  for (const child of node.children || []) flatten(child, out)
  return out
}

function texts (node) {
  return flatten(node).map((n) => {
    const kids = (n.children || []).filter((c) => typeof c === 'string')
    return kids.join('')
  }).filter(Boolean)
}

const byTitle = (node, title) => flatten(node).find((n) => n.props && typeof n.props.title === 'string' && n.props.title.includes(title) && n.type === 'button')
const byLabel = (node, label) => flatten(node).find((n) => n.type === 'button' && (n.children || []).join('').includes(label))
const byText = (node, part) => flatten(node)
  .filter((n) => n.type === 'button' && n.props && typeof n.props.onClick === 'function')
  .find((n) => texts(n).join('|').includes(part))
const localDateKey = (at) => {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

const failures = []
function check (ok, label) {
  if (!ok) failures.push(label)
  console.log((ok ? 'PASS ' : 'FAIL ') + label)
}

const approval = (h, key, extra) => ({
  kind: 'approval', key, toolName: 'bash', answerable: true,
  answer: async (outcome) => { h.answers.push(outcome) }, ...extra,
})

async function main () {
  // 1. registration
  const h = makeContext()
  check(entryFor(h, 'conversation.session.header.actions') !== undefined, 'registers the conversation header slot')
  check(entryFor(h, 'shell.overlay') === undefined, 'no longer registers a global overlay')
  check(entryFor(h, 'settings.section') !== undefined, 'registers settings.section')
  check(entryFor(h, 'conversation.view') !== undefined, 'registers the conversation tab')
  check(entryFor(h, 'conversation.view').options.id === 'auto-approve-log', 'record tab id')
  check(entryFor(h, 'conversation.view').options.label() === '审批记录', 'record tab label')

  const split = makeContext(undefined, false, undefined, new Map(), true)
  check(!split.registered.length && !split.posts.length, 'waits for the separate status service before mounting')
  const stopStatus = split.mountStatus()
  check(split.registered.map(e => e.options.id).join(',') === 'auto-approve-lite,auto-approve,auto-approve-log', 'mounts all three entries with the injected status service')
  stopStatus()
  check(split.statusListeners.size === 0, 'unsubscribes when the status service stops')
  const previousPosts = split.posts.length
  const stopAgain = split.mountStatus()
  check(split.statusListeners.size === 1 && split.posts.length > previousPosts, 'restarts status and host synchronization after service replacement')
  stopAgain()

  // A click from an old render must never act on the next request.
  const stalePrompt = makeContext()
  await tick()
  stalePrompt.setPending('s1', approval(stalePrompt, 'stalePrompt'))
  const staleOnce = byLabel(chip(stalePrompt), '只这一次')
  stalePrompt.setPending('s1', approval(stalePrompt, 'new'))
  await staleOnce.props.onClick()
  check(!stalePrompt.answers.length, 'stale prompt cannot answer the replacement')
  const heldCards = makeContext({ __hostArmed: { s1: 'low' } })
  await tick()
  const heldReason = { reason: '⛔ [outside] test' }
  heldCards.setPending('s1', approval(heldCards, 'first', heldReason))
  const staleChip = flatten(chip(heldCards))
  heldCards.setPending('s1', approval(heldCards, 'second', heldReason))
  await byLabel(staleChip, '这次').props.onClick()
  await byLabel(staleChip, '升到中档').props.onClick()
  check(!heldCards.answers.length && !heldCards.arms().length, 'stale blocked chip neither raises nor answers')

  await byLabel(chip(heldCards), '这次').props.onClick()
  await tick()
  check(heldCards.answers.length === 1 && heldCards.records('s1').length === 2, 'live button still works and updates the existing row')

  const slowCheck = deferred()
  let holdCheck = false
  const fastHuman = makeContext({ __hostArmed: { s1: 'medium' } }, false, ({ url }) => {
    if (holdCheck && url.includes('/arm?')) return slowCheck.promise
  })
  await tick()
  holdCheck = true
  const handled = approval(fastHuman, 'fast-human', { callId: 'fast' })
  fastHuman.setPending('s1', handled)
  handled.answerable = false
  fastHuman.clearPending('s1')
  slowCheck.resolve(reply({ ok: true, level: 'medium' }))
  await tick()
  check(fastHuman.records('s1').length === 1 && fastHuman.records('s1')[0].decision === 'manual' && !fastHuman.answers.length, 'native card settled during arm read gets one manual row')

  const opening = deferred()
  const startup = makeContext(undefined, false, ({ url }) => url.includes('/arm?') ? opening.promise : undefined)
  startup.setPending('s1', approval(startup, 'opening', heldReason))
  await tick()
  const openingKey = startup.records('s1')[0].key
  startup.clearPending('s1')
  opening.resolve(reply({ ok: true, level: 'low' }))
  await tick()
  check(startup.records('s1').length === 1 && startup.records('s1')[0].key === openingKey && startup.records('s1')[0].level === 'low', 'late Host tier corrects only the original row even after settlement')
  const countReads = () => startup.posts.filter(r => r.url.includes('/arm?sessionId=s1')).length
  const beforeOther = countReads()
  for (let i = 0; i < 10; i++) {
    startup.status.set('s1', { ...startup.status.get('s1') })
    startup.clearPending(`other-${i}`)
    await tick()
  }
  check(countReads() === beforeOther, 'other sessions do not refetch an unchanged current tier even with new status objects')

  // 2. plain approval while unarmed: prompt, no answer, one manual record
  h.setPending('s1', approval(h, 'approval:1'))
  await tick()
  let tree = chip(h)
  check(texts(tree).some((t) => t.includes('要不要自动审批')), 'shows the prompt')
  check(h.answers.length === 0, 'does not answer before enabling')
  check(h.records('s1').length === 1 && h.records('s1')[0].decision === 'manual', 'records the pending approval as manual')

  // 2b. the chip belongs to a conversation: another conversation renders nothing
  check(flatten(chip(h, 's2')).length === 0, 'renders nothing for a conversation it is not armed for')
  check(flatten(chip(h, null)).length === 0, 'renders nothing without a conversation')

  // 3. enabling arms the host but leaves the already-visible approval to the user
  byLabel(tree, '开启').props.onClick()
  await tick()
  check(JSON.stringify(h.arms()) === JSON.stringify([{ sessionId: 's1', level: 'medium' }]), 'arms the host at the current tier through the route')
  check(h.answers.length === 0, 'does not answer an approval that was already pending when enabling')
  check(texts(chip(h)).some((t) => t.includes('自动审批中') || t.includes('已自动放行')), 'chip says armed right after enabling')
  check(texts(chip(h)).some(t => t.includes('本次仍需确认')), 'enabling distinguishes the current manual card from future automatic approvals')
  check(h.records('s1').length === 1 && h.records('s1')[0].decision === 'manual', 'keeps the pending approval recorded as manual')

  // An interaction can be temporarily hidden by a higher-priority pending item.
  const returning = makeContext()
  await tick()
  const existing = approval(returning, 'existing-card')
  returning.setPending('s1', existing)
  await byLabel(chip(returning), '开启').props.onClick()
  returning.setPending('s1', { kind: 'question', key: 'temporary' })
  returning.setPending('s1', existing)
  await tick()
  check(returning.answers.length === 0 && returning.records('s1')[0]?.decision === 'manual', 'a pre-existing card that becomes visible again stays manual')
  check(texts(chip(returning)).some(t => t.includes('本次仍需确认')), 'a resurfaced manual request retains its guidance')

  // 4. the next approval is answered silently and recorded
  h.clearPending('s1')
  h.setPending('s1', approval(h, 'approval:2', { toolName: 'write' }))
  await tick()
  await tick()
  check(h.answers.length === 1, 'auto answers only approvals that arrive after arming and Host confirmation')
  check(h.records('s1').length === 2 && h.records('s1')[0].tool === 'write', 'records the second approval')
  tree = chip(h)
  check(texts(tree).some((t) => t.includes('自动审批中') || t.includes('已自动放行')), 'chip says armed')
  check(flatten(chip(h, 's2')).length === 0, 'still nothing for another conversation while s1 is armed')
  check(flatten(tree)[0]?.props.title === undefined, 'ordinary armed capsule has no tooltip')
  check(!flatten(tree).some(n => n.props?.onPointerEnter || n.props?.onPointerLeave), 'ordinary armed capsule does not open a hover overlay')

  // 5. held approval: not answered, reason shown, recorded as manual
  h.clearPending('s1')
  const held = approval(h, 'approval:3', {
    displayReason: { en: '⛔ destructive command', zh: '⛔ 这是破坏性操作，仅高档放行' },
  })
  h.setPending('s1', held)
  await tick()
  check(h.answers.length === 1, 'does not auto answer a held approval')
  tree = chip(h)
  check(texts(tree).some((t) => t.includes('这是破坏性操作')), 'shows why it was held')
  const heldRecord = h.records('s1')[0]
  check(heldRecord.decision === 'manual' && heldRecord.note.includes('超档'), 'records it manual with the reason')

  // 6. The capsule has no history overlay, but the held reason stays accessible.
  check(!flatten(tree).some(n => n.props?.onPointerEnter || n.props?.onPointerLeave), 'capsule does not handle hover')
  check(flatten(tree)[0]?.props.title === '这是破坏性操作，仅高档放行', 'held capsule still shows the full reason')

  // 7. the conversation tab lists 自动 / 手动 with the tier, one card per record
  const tab = h.renderRecords('s1')
  const tabTexts = texts(tab)
  check(tabTexts.some((t) => t.includes('审批记录')), 'tab title')
  check(tabTexts.includes('自动') && tabTexts.includes('手动'), 'tab marks auto and manual')
  check(tabTexts.some((t) => t.includes('中档')), 'tab shows the tier in effect')
  check(tabTexts.some((t) => t.includes('破坏性')), 'tab shows the reason')
  const cards = flatten(tab).filter((n) => n.props && n.props.style && n.props.style.borderRadius === '12px')
  check(cards.length === h.records('s1').length, 'one card per record')
  check(cards.length > 0 && cards[0].props.style.borderBottom === undefined, 'records are cards, not divider rows')
  check(!texts(tab).some((text) => text.includes('清空')) && !flatten(tab).some((n) => n.type === 'button' && String(n.children).includes('删除')), 'record tab has no manual deletion control')
  const dateTrigger = tree => flatten(tree).find(n => n.type === 'button' && n.props['aria-expanded'] !== undefined)
  const dateButton = (tree, date) => flatten(tree).find(n => n.type === 'button' && n.props['aria-label'] === date)
  const todayDate = new Date()
  const todayKey = localDateKey(todayDate)
  check(texts(dateTrigger(tab)).includes(`日期范围 ${todayKey}`), 'records default to today')
  check(tabTexts.some(t => t.includes('共 ') && t.includes('自动') && t.includes('手动')), 'shows statistics for the applied range')
  dateTrigger(tab).props.onClick()
  let calendarView = h.renderRecords('s1')
  check(!flatten(calendarView).some(n => n.type === 'input' && n.props.type === 'date') && !texts(calendarView).includes('清除'), 'uses a calendar without a native clear action')
  dateButton(calendarView, '下个月').props.onClick()
  calendarView = h.renderRecords('s1')
  const emptyKey = localDateKey(new Date(todayDate.getFullYear(), todayDate.getMonth() + 1, 1))
  dateButton(calendarView, emptyKey).props.onClick()
  calendarView = h.renderRecords('s1')
  check(texts(calendarView).some(t => t.includes('请选择结束日期')) && texts(dateTrigger(calendarView)).includes(`日期范围 ${todayKey}`), 'first click keeps the previous filter and asks for the end date')
  dateButton(calendarView, emptyKey).props.onClick()
  const emptyView = h.renderRecords('s1')
  check(!dateTrigger(emptyView).props['aria-expanded'] && texts(emptyView).includes(`${emptyKey} 没有审批记录。`), 'two clicks on an empty day apply that day and close the calendar')

  const olderAt = new Date(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate() - 1, 12).getTime()
  const dateHistory = makeContext({
    'dsh-auto-approve-lite/schema': '"3"',
    'dsh-auto-approve-lite/records/v1': JSON.stringify({ s1: [
      { at: Date.now(), decision: 'auto', tool: 'today tool', level: 'low', note: '', key: 'today' },
      { at: olderAt, decision: 'manual', tool: 'older tool', level: 'medium', note: 'reviewed', key: 'older' },
    ] }),
  })
  let historyView = dateHistory.renderRecords('s1')
  check(texts(historyView).some((t) => t.includes('today tool')) && !texts(historyView).some((t) => t.includes('older tool')), 'default date excludes previous-day records')
  const olderKey = localDateKey(olderAt)
  dateTrigger(historyView).props.onClick()
  historyView = dateHistory.renderRecords('s1')
  dateButton(historyView, todayKey).props.onClick()
  historyView = dateHistory.renderRecords('s1')
  // Arrow navigation also crosses month boundaries without clearing the first date.
  dateButton(historyView, todayKey).props.onKeyDown({ key: 'ArrowLeft', preventDefault () {}, stopPropagation () {} })
  historyView = dateHistory.renderRecords('s1')
  check(dateButton(historyView, olderKey).props.tabIndex === 0 && texts(historyView).some(t => t.includes(`已选 ${todayKey}`)), 'keyboard navigation preserves the pending start date')
  dateButton(historyView, olderKey).props.onClick()
  historyView = dateHistory.renderRecords('s1')
  check(texts(dateTrigger(historyView)).includes(`日期范围 ${olderKey} 至 ${todayKey}`), 'reverse clicks normalize the date range')
  check(texts(historyView).includes('older tool') && texts(historyView).includes('today tool'), 'date range includes both endpoints')
  check(texts(historyView).includes('共 2 条 · 自动 1 · 手动 1') && texts(historyView).some(t => t.startsWith(`${olderKey} `)), 'multi-day results show the date and total statistics')
  dateTrigger(historyView).props.onClick()
  historyView = dateHistory.renderRecords('s1')
  dateButton(historyView, olderKey).props.onClick()
  historyView = dateHistory.renderRecords('s1')
  flatten(historyView).find(n => n.props.role === 'group').props.onKeyDown({ key: 'Escape', preventDefault () {}, stopPropagation () {} })
  historyView = dateHistory.renderRecords('s1')
  check(texts(historyView).includes('共 2 条 · 自动 1 · 手动 1') && !dateTrigger(historyView).props['aria-expanded'], 'Escape abandons the pending selection')
  dateTrigger(historyView).props.onClick()
  historyView = dateHistory.renderRecords('s1')
  dateButton(historyView, olderKey).props.onClick()
  historyView = dateHistory.renderRecords('s1')
  dateButton(historyView, olderKey).props.onClick()
  historyView = dateHistory.renderRecords('s1')
  check(texts(historyView).includes('older tool') && !texts(historyView).includes('today tool') && texts(historyView).includes('共 1 条 · 自动 0 · 手动 1'), 'selecting the same day twice filters and counts only that day')

  const retained = Array.from({ length: 1001 }, (_, index) => ({ at: index + 1, decision: 'manual', tool: `tool-${index}`, level: 'low', note: '', key: `record-${index}` }))
  const unlimited = makeContext({
    'dsh-auto-approve-lite/schema': '"3"',
    'dsh-auto-approve-lite/records/v1': JSON.stringify({ s1: retained }),
  })
  unlimited.setPending('s1', approval(unlimited, 'new-record'))
  await tick()
  check(unlimited.records('s1').length === 1002, 'retains approvals beyond the former 1000-record limit')

  // 7b. disarming while a held approval waits must not re-ask to arm (and never answers it)
  tree = chip(h)
  byTitle(tree, '取消自动审批').props.onClick()
  await tick()
  tree = chip(h)
  check(!texts(tree).some((t) => t.includes('要不要自动审批')), 'does not re-ask while a held approval waits')
  check(h.answers.length === 1, 'never answers the held approval')
  h.clearPending('s1')
  h.setPending('s1', approval(h, 'approval:3c'))
  tree = chip(h)
  byLabel(tree, '开启').props.onClick()
  await tick()

  // 8. ✕ disarms and tells the host
  h.clearPending('s1')
  h.setPending('s1', approval(h, 'approval:4'))
  tree = chip(h)
  byTitle(tree, '取消自动审批').props.onClick()
  await tick()
  check(h.arms().some((one) => one.sessionId === 's1' && one.level === ''), 'disarms the host')
  check(!texts(chip(h)).some((t) => t.includes('自动审批中')), 'chip stops saying armed')
  check(h.storage.get('dsh-auto-approve-lite/v1') === '[]', 'forgets the conversation on ✕')

  // 9. Settings and capsule share the focused conversation's selected tier.
  const selector = (node) => flatten(node).find(n => n.type === 'select' && n.props['aria-label'] === '自动审批档位')
  const pin = (node) => flatten(node).find(n => n.props['aria-label'] === '置顶自动审批胶囊')
  const selectTier = (node, value) => selector(node).props.onChange({ target: { value } })
  const settingsTier = (ctx) => ['低档', '中档', '高档'].find(label => byText(ctx.renderSettings(), label).props['aria-pressed'])
  h.setPending('s1', approval(h, 'approval:5'))
  byLabel(chip(h), '开启').props.onClick()
  await tick()
  const answersBeforeSwitch = h.answers.length
  byText(h.renderSettings(), '高档').props.onClick()
  await tick()
  check(h.hostArmed.get('s1') === 'high' && selector(chip(h)).props.value === 'high', 'settings change the armed conversation tier and update the capsule')
  selectTier(chip(h), 'low')
  await tick()
  check(h.hostArmed.get('s1') === 'low' && settingsTier(h) === '低档', 'capsule downgrades the armed conversation and updates settings')
  check(h.answers.length === answersBeforeSwitch, 'ordinary tier changes leave an existing approval pending')
  byTitle(chip(h), '取消自动审批').props.onClick()
  await tick()
  h.clearPending('s1')
  check(settingsTier(h) === '中档', 'armed tier changes preserve the default for future arming')
  byText(h.renderSettings(), '高档').props.onClick()
  h.setPending('s1', approval(h, 'approval:6'))
  check(selector(chip(h)).props.value === 'high', 'settings update the unarmed capsule immediately')
  byLabel(chip(h), '开启').props.onClick()
  await tick()
  check(h.hostArmed.get('s1') === 'high', 'uses the new default on the next arming')

  const pinned = makeContext()
  await tick()
  check(flatten(chip(pinned)).length === 0, 'idle capsule stays hidden by default')
  const pinSetting = flatten(pinned.renderSettings()).find(n => n.type === 'input' && n.props.type === 'checkbox')
  pinSetting.props.onChange({ target: { checked: true } })
  check(texts(chip(pinned)).includes('自动审批未开启') && pin(chip(pinned)).props['aria-pressed'], 'settings can pin the inactive capsule')
  selectTier(chip(pinned), 'low')
  check(settingsTier(pinned) === '低档' && pinned.arms().length === 0, 'selecting a tier on the pinned inactive capsule updates only the default')
  const reopenedPin = makeContext(pinned.storage)
  await tick()
  check(texts(chip(reopenedPin)).includes('自动审批未开启') && selector(chip(reopenedPin)).props.value === 'low', 'pin and default survive reloading the same origin')
  byLabel(chip(pinned), '开启').props.onClick()
  await tick()
  check(pinned.hostArmed.get('s1') === 'low', 'pinned inactive capsule can explicitly enable auto approval')
  byTitle(chip(pinned), '取消自动审批').props.onClick()
  await tick()
  check(texts(chip(pinned)).includes('自动审批未开启') && !pinned.hostArmed.has('s1'), 'disabling auto approval preserves the pinned idle capsule')
  pinned.setPending('s1', approval(pinned, 'pinned-prompt'))
  check(byLabel(chip(pinned), '只这一次') !== undefined, 'pinning preserves the one-time choice on a pending prompt')
  byTitle(chip(pinned), '关闭这次提示').props.onClick()
  check(texts(chip(pinned)).includes('自动审批未开启') && pinned.answers.length === 0, 'closing the prompt returns to pinned idle without answering')
  pin(chip(pinned)).props.onClick()
  check(flatten(chip(pinned)).length === 0 && flatten(pinned.renderSettings()).find(n => n.type === 'input' && n.props.type === 'checkbox').props.checked === false, 'unpinning returns to hidden idle and updates settings')

  const tierWrite = deferred()
  const oldTier = deferred()
  let verifying = false
  const interrupted = makeContext({ __hostArmed: { s1: 'low' } }, false, ({ url }) => verifying && url.includes('/arm?') ? oldTier.promise : undefined)
  await tick()
  verifying = true
  interrupted.setPending('s1', approval(interrupted, 'tier-change'))
  selectTier(chip(interrupted), 'medium')
  oldTier.resolve(reply({ ok: true, level: 'low' }))
  await tick()
  check(interrupted.answers.length === 0 && interrupted.records('s1')[0]?.decision === 'manual' && interrupted.records('s1')[0].level === 'low', 'a tier change during per-card verification immediately records a manual handover at the original tier')
  const switching = makeContext({ __hostArmed: { s1: 'medium', s2: 'low' } }, false, ({ body }) => {
    if (body?.sessionId === 's1' && body.level === 'high') return tierWrite.promise
  })
  await tick()
  selectTier(chip(switching), 'high')
  check(selector(chip(switching)).props.disabled && settingsTier(switching) === '中档', 'tier selection waits for Host confirmation in both places')
  tierWrite.resolve(failure)
  await tick()
  check(selector(chip(switching)).props.value === 'medium' && !selector(chip(switching)).props.disabled && flatten(chip(switching)).some(n => n.props.title === '切换失败，请重试'), 'a rejected switch restores the Host tier and reports failure')
  check(switching.hostArmed.get('s2') === 'low', 'switching a tier leaves other conversations unchanged')

  const closeWrite = deferred()
  let rejectArmRead = false
  let closeAttempts = 0
  const closing = makeContext({ __hostArmed: { s1: 'low' }, 'dsh-auto-approve-lite/pinned/v1': 'true' }, false, ({ url, body }) => {
    if (body?.level === '' && ++closeAttempts === 1) return closeWrite.promise
    if (url.includes('/arm?') && rejectArmRead) return failure
  })
  await tick()
  rejectArmRead = true
  byTitle(chip(closing), '取消自动审批').props.onClick()
  check(texts(chip(closing)).includes('自动审批中') && byTitle(chip(closing), '取消自动审批').props.disabled, 'closing preserves the last confirmed state while the Host reply is pending')
  closeWrite.resolve(failure)
  await tick()
  check(byLabel(chip(closing), '重试') !== undefined && closing.hostArmed.get('s1') === 'low', 'a failed close with an unavailable Host read retains the armed state and offers a retry')
  rejectArmRead = false
  byLabel(chip(closing), '重试').props.onClick()
  await tick()
  check(!selector(chip(closing)).props.disabled, 'reading the Host again makes the tier picker available')
  await byTitle(chip(closing), '取消自动审批').props.onClick()
  check(texts(chip(closing)).includes('自动审批未开启') && !closing.hostArmed.has('s1'), 'retrying close returns to pinned idle after acknowledgement')

  const cachedState = {
    'dsh-auto-approve-lite/schema': '"3"', 'dsh-auto-approve-lite/v1': '["s1"]',
    'dsh-auto-approve-lite/session-levels/v1': '{"s1":"high"}', __hostArmed: { s1: 'low' },
  }
  let offline = true
  const cached = makeContext(cachedState, false, ({ url }) => offline && url.includes('/arm?') ? failure : undefined)
  check(!texts(chip(cached)).includes('自动审批中'), 'a cached tier does not claim to be active while checking')
  await tick()
  check(texts(chip(cached)).some(t => t.includes('未确认')) && byLabel(chip(cached), '重试') && selector(chip(cached)).props.disabled, 'offline cache indicates manual handling and offers a retry')
  check(byLabel(cached.renderSettings(), '重新读取当前档位') !== undefined, 'settings expose the same offline retry')
  cached.setPending('s1', approval(cached, 'offline-card'))
  await tick()
  offline = false
  byLabel(chip(cached), '重试')?.props.onClick()
  await tick()
  check(!cached.answers.length && !cached.arms().length && selector(chip(cached)).props.value === 'low' && !selector(chip(cached)).props.disabled, 'retry reads the Host tier without rearming or answering an old prompt')
  check(!byLabel(chip(cached), '重试') && !texts(chip(cached)).some(t => t.includes('未确认')), 'successful reconciliation clears the stale read failure')

  for (const state of [{ ok: false, level: 'medium' }, { level: 'medium' }, { ok: false, level: 'high' }, { ok: true, level: 'invalid' }, { ok: false, level: null }]) {
    let reject = false
    const checkArm = makeContext({ __hostArmed: { s1: 'medium' } }, false, ({ url }) => reject && url.includes('/arm?') ? reply(state) : undefined)
    await tick()
    reject = true
    checkArm.setPending('s1', approval(checkArm, 'not-confirmed'))
    await tick()
    check(!checkArm.answers.length && checkArm.records('s1')[0]?.decision === 'manual', `invalid per-call confirmation is manual: ${JSON.stringify(state)}`)
    check(selector(chip(checkArm))?.props.value === 'medium' && byLabel(chip(checkArm), '重试') !== undefined, 'invalid confirmation never overwrites the last known tier')
    reject = false
    byLabel(chip(checkArm), '重试')?.props.onClick()
    await tick()
    checkArm.clearPending('s1')
    checkArm.setPending('s1', approval(checkArm, 'next-card'))
    await tick()
    check(checkArm.answers.length === 1 && checkArm.records('s1').length === 2, 'confirmed recovery resumes only for later requests')
  }

  const oldRead = deferred()
  let stall = false
  const parallel = makeContext({ __hostArmed: { s1: 'medium' } }, false, ({ url }) => {
    if (stall && url.includes('/arm?sessionId=s1')) { stall = false; return oldRead.promise }
  })
  await tick()
  stall = true
  parallel.clearPending('s1')
  parallel.hostArmed.delete('s1')
  parallel.setPending('s1', approval(parallel, 'remote-off'))
  await tick()
  oldRead.resolve(reply({ ok: true, level: 'medium' }))
  await tick()
  check(!parallel.answers.length && !byTitle(chip(parallel), '取消自动审批'), 'a stale background GET cannot restore a tier after a newer per-call off result')

  // A background conversation can become current while the card check is still pending.
  for (const level of [null, 'high', undefined]) {
    const cardRead = deferred()
    let reads = 0
    const focus = makeContext({ __hostArmed: { s1: 'low' } }, false, ({ url }) => {
      if (!url.includes('/arm?sessionId=s1')) return
      if (++reads === 2) return cardRead.promise
      if (reads === 3) return level === undefined ? failure : reply({ ok: true, level })
    })
    await tick()
    focus.select('s2')
    focus.setPending('s1', approval(focus, 'background-card'))
    focus.select('s1')
    await tick()
    cardRead.resolve(reply({ ok: true, level: 'low' }))
    await tick()
    const rows = focus.records('s1')
    check(!focus.answers.length && rows.length === 1 && rows[0].decision === 'manual' && rows[0].level === 'low', `focus reconciliation (${level}) hands off the background card at its original tier`)
  }

  const turnedOff = makeContext({ __hostArmed: { s1: 'low' } })
  await tick()
  turnedOff.hostArmed.delete('s1')
  turnedOff.setPending('s1', approval(turnedOff, 'no-longer-armed'))
  await tick()
  check(!turnedOff.answers.length && turnedOff.records('s1')[0]?.level === 'low', 'a remote close does not overwrite the request tier with the next default')

  // 10. the relay reports detachment, with the same ID able to reattach.
  const ledgerBeforeDetach = h.records('s1')
  h.emitRemoved('s1')
  check(JSON.stringify(h.records('s1')) === JSON.stringify(ledgerBeforeDetach), 'retains history on detachment')
  check(flatten(chip(h, 's1')).length === 0, 'clears active state on detachment')
  h.emitAdded('s1')
  await tick()
  check(h.hostArmed.get('s1') === 'high' && texts(chip(h)).some((t) => t.includes('自动审批中')), 'reattached session reads its Host arm')

  // 11. state written by an older build is dropped exactly once
  const old = makeContext({
    'dsh-auto-approve-lite/records/v1': JSON.stringify({ s9: [{ at: 1, tool: 'bash' }] }),
    'dsh-auto-approve-lite/v1': JSON.stringify(['s9']),
  })
  await tick()
  check(old.stored(LEGACY, 's9').length === 1 && old.records('s9').length === 0, 'preserves malformed records from an older schema in local storage')
  check(old.storage.get('dsh-auto-approve-lite/v1') === undefined, 'wipes old arming entries')
  check(old.storage.get('dsh-auto-approve-lite/schema') === '"3"', 'stamps the schema when wiping')

  // 12. Partial status snapshots and detachment both preserve the ledger.
  const partial = makeContext({
    'dsh-auto-approve-lite/schema': '"3"',
    [LEGACY]: JSON.stringify({ s9: [row('s9-history')] }),
  })
  partial.setPending('s1', approval(partial, 'approval:1'))
  await tick()
  check(partial.records('s9').length === 1, 'keeps records absent from a partial session-status snapshot')
  partial.emitRemoved('s9')
  check(partial.records('s9').length === 1, 'detachment preserves previously saved records')

  // 13. a held approval offers two explicit paths: just this once, or raise the tier
  const pick = makeContext()
  byText(entryFor(pick, 'settings.section').Component({ close: () => {} }), '低档').props.onClick()
  pick.setPending('s1', approval(pick, 'approval:1'))
  byLabel(chip(pick), '开启').props.onClick()
  await tick()
  pick.clearPending('s1')
  pick.setPending('s1', approval(pick, 'approval:2', {
    displayReason: { en: '⛔ [outside] outside the workspace', zh: '⛔ [outside] 会写到工作区之外' },
  }))
  let pickTree = chip(pick)
  check(flatten(pickTree).some((n) => n.type === 'button' && (n.children || []).includes('这次')), 'offers allow-once')
  check(flatten(pickTree).some((n) => n.type === 'button' && String((n.children || []).join('')).startsWith('升到')), 'offers a raise')
  await tick()
  const countBeforeAllow = pick.records('s1').length
  await byLabel(pickTree, '这次').props.onClick()
  await tick()
  check(pick.answers[pick.answers.length - 1] === 'allowed-once', 'allow-once answers the held approval')
  check(pick.storage.get('dsh-auto-approve-lite/level/v1') === '"low"', 'allow-once keeps the tier')
  check(pick.records('s1').length === countBeforeAllow && pick.records('s1').some(entry => entry.note.includes('只放行这一次')), 'updates the manual record in place after allow-once')

  pick.clearPending('s1')
  pick.setPending('s1', approval(pick, 'approval:3', {
    displayReason: { en: '⛔ destructive', zh: '⛔ 这是破坏性 / 系统级操作' },
  }))
  pickTree = chip(pick)
  byLabel(pickTree, '升到高档').props.onClick()
  await tick()
  check(JSON.parse(pick.storage.get('dsh-auto-approve-lite/session-levels/v1'))['s1'] === 'high', 'raise lifts only this conversation to high')
  check(pick.arms().some((one) => one.sessionId === 's1' && one.level === 'high'), 'raise re-arms the host at the new tier')
  check(pick.answers[pick.answers.length - 1] === 'allowed-once', 'raise releases the waiting approval')

  // 14. local state never re-arms a Host that reports this conversation is off.
  const restored = makeContext({
    'dsh-auto-approve-lite/schema': '"3"',
    'dsh-auto-approve-lite/v1': JSON.stringify(['s2']),
    __hostArmed: { s2: 'medium' },
  })
  await tick()
  check(restored.arms().length === 0, 'does not re-arm a Host-disarmed conversation from stale local state')
  restored.setPending('s2', approval(restored, 'approval:1'))
  check(texts(chip(restored, 's2')).some((t) => t.includes('自动审批中') || t.includes('已自动放行')), 'a Host-armed conversation stays armed after reload')
  check(restored.answers.length === 0, 'does not answer while the Host reports disarmed')

  // 15. the same page load tells the Host only once per conversation
  const quiet = makeContext({ 'dsh-auto-approve-lite/schema': '"3"', 'dsh-auto-approve-lite/v1': JSON.stringify(['s2']) })
  await tick()
  flatten(chip(quiet, 's2'))
  await tick()
  flatten(chip(quiet, 's2'))
  await tick()
  check(quiet.arms().length === 0, 'does not send POST arm requests merely because an already-armed pill rendered')

  // 16. a Host that never confirms the arming leaves approvals to the human
  const mute = makeContext({ 'dsh-auto-approve-lite/schema': '"3"' }, true)
  mute.setPending('s1', approval(mute, 'approval:1'))
  byLabel(chip(mute), '开启').props.onClick()
  await tick()
  check(mute.arms().length === 1, 'tried to arm the Host')
  check(mute.answers.length === 0, 'never answers while the Host has not confirmed the arming')
  mute.setPending('s1', approval(mute, 'approval:2'))
  await tick()
  check(mute.answers.length === 0, 'keeps leaving approvals to the human')

  // 17. every tier auto-answers ordinary approvals, but low/medium preserve held ones.
  for (const tier of ['low', 'medium', 'high']) {
    const matrix = makeContext()
    byText(entryFor(matrix, 'settings.section').Component({ close: () => {} }), `${tier === 'low' ? '低' : tier === 'medium' ? '中' : '高'}档`).props.onClick()
    matrix.setPending('s1', approval(matrix, `${tier}:single`))
    byLabel(chip(matrix), '只这一次').props.onClick()
    await tick()
    check(matrix.answers.length === 1 && matrix.answers[0] === 'allowed-once' && !matrix.arms().length, `${tier}: capsule grants once without arming`)
    matrix.clearPending('s1')
    matrix.answers.length = 0
    matrix.setPending('s1', approval(matrix, `${tier}:initial`))
    check(matrix.answers.length === 0, `${tier}: next approval still waits after single grant`)
    byLabel(chip(matrix), '开启').props.onClick()
    await tick()
    check(matrix.answers.length === 0 && matrix.arms().some((one) => one.level === tier), `${tier}: enabling arms but leaves the already-pending approval to the user`)
    matrix.clearPending('s1')
    matrix.setPending('s1', approval(matrix, `${tier}:next`))
    await tick()
    await tick()
    check(matrix.answers.length === 1, `${tier}: auto-answers a subsequent ordinary approval`)
    if (tier !== 'high') {
      matrix.clearPending('s1')
      matrix.setPending('s1', approval(matrix, `${tier}:held`, {
        displayReason: { en: '⛔ [danger] destructive operation', zh: '⛔ [danger] 这是破坏性操作' },
      }))
      await tick()
      check(matrix.answers.length === 1, `${tier}: automatic mode leaves tier-blocked approval for user`)
    }
  }

  // 18. Raising a low tier to medium releases an outside-workspace approval.
  const midRaise = makeContext()
  byText(entryFor(midRaise, 'settings.section').Component({ close: () => {} }), '低档').props.onClick()
  midRaise.setPending('s1', approval(midRaise, 'mid:initial'))
  byLabel(chip(midRaise), '开启').props.onClick()
  await tick()
  midRaise.clearPending('s1')
  midRaise.setPending('s1', approval(midRaise, 'mid:held', {
    displayReason: { en: '⛔ [outside] outside workspace', zh: '⛔ [outside] 工作区之外，需要中档' },
  }))
  byLabel(chip(midRaise), '升到中档').props.onClick()
  await tick()
  check(JSON.parse(midRaise.storage.get('dsh-auto-approve-lite/session-levels/v1'))['s1'] === 'medium', 'raise selects medium for outside-workspace approval')
  check(midRaise.arms().some((one) => one.sessionId === 's1' && one.level === 'medium'), 'raise syncs medium tier to host')
  check(midRaise.answers.at(-1) === 'allowed-once', 'raising to medium releases the waiting approval once')

  // 19. the prompt offers "just this once": it answers the call without arming
  const once = makeContext()
  once.setPending('s1', approval(once, 'approval:1', { toolName: 'write' }))
  tree = chip(once)
  byLabel(tree, '只这一次').props.onClick()
  await tick()
  check(once.answers.length === 1 && once.answers[0] === 'allowed-once', 'allows the call just once from the prompt')
  check(once.arms().length === 0, 'allow-once never arms the conversation')
  check(!texts(chip(once)).some((t) => t.includes('自动审批中')), 'the chip never claims it is armed after allow-once')
  check(once.records('s1')[0].decision === 'manual', 'allow-once stays a manual record')

  const hostOnly = makeContext({ __hostArmed: { s1: 'low', s2: 'medium' } })
  await tick()
  check(texts(chip(hostOnly)).some(t => t.includes('低档')), 'initial selection discovers Host-only arming after migration')
  hostOnly.select('s2')
  await tick()
  check(texts(chip(hostOnly, 's2')).some(t => t.includes('中档')), 'selecting a conversation discovers its Host-only tier')
  hostOnly.emitRemoved('s2')
  hostOnly.hostArmed.delete('s2')
  hostOnly.emitAdded('s2')
  await tick()
  hostOnly.hostArmed.set('s2', 'high')
  hostOnly.clearPending('s2')
  await tick()
  check(texts(chip(hostOnly, 's2')).some(t => t.includes('高档')), 'status changes discover CLI arming on the current page')

  const journal = deferred()
  const arm = deferred()
  const race = makeContext(undefined, false, ({ url }) => {
    if (url.includes('/journal')) return journal.promise
    if (url.includes('/arm')) return arm.promise
  })
  race.setPending('s1', approval(race, 'stale', { callId: 'stale-call' }))
  race.emitRemoved('s1')
  race.clearPending('s2')
  journal.resolve(reply({ entries: [{ callId: 'stale-call', command: 'stale command' }] }))
  arm.resolve(reply({ level: 'high' }))
  await tick()
  check(race.records('s1').length === 1 && race.records('s1')[0].command === undefined, 'delayed journal cannot update the detached ledger or revive the live cache')
  check(flatten(chip(race)).length === 0 && race.answers.length === 0, 'delayed reconciliation and status snapshots cannot revive detached approvals')

  const settlement = deferred()
  hostOnly.clearPending('s1')
  hostOnly.setPending('s1', approval(hostOnly, 'rejected', { answer: () => settlement.promise }))
  await tick()
  check(hostOnly.records('s1').length === 0, 'does not record an automatic grant while the answer is pending')
  settlement.reject(new Error('already settled'))
  await tick()
  check(hostOnly.records('s1').length === 1 && hostOnly.records('s1')[0].decision === 'manual', 'a rejected answer is never counted as an automatic grant')
  hostOnly.setPending('s1', approval(hostOnly, 'marked', { displayReason: 'Friendly title', reason: '⛔ [danger] underlying reason' }))
  await tick()
  check(hostOnly.answers.length === 0 && texts(chip(hostOnly)).some(t => t.includes('拦下')), 'a marker in reason survives an unmarked displayReason')

  const rules = deferred()
  const edit = makeContext(undefined, false, ({ url, body }) => {
    if (!url.includes('/rules')) return
    return body ? reply({ ok: true }) : rules.promise
  })
  let settings = edit.renderSettings()
  check(byLabel(settings, '保存规则').props.disabled && flatten(settings).filter(n => n.type === 'textarea').every(n => n.props.disabled), 'rules cannot be edited or saved while loading')
  byLabel(settings, '保存规则').props.onClick()
  rules.resolve(reply({ ok: true, allow: ['npm test'], ask: ['git push *'] }))
  await tick()
  settings = edit.renderSettings()
  check(!byLabel(settings, '保存规则').props.disabled && flatten(settings).some(n => n.type === 'textarea' && n.props.value === 'npm test'), 'valid GET loads the existing rules before editing')
  byLabel(settings, '保存规则').props.onClick()
  check(edit.posts.filter(post => post.url.includes('/rules') && post.body).length === 1, 'only the loaded editor can submit rules')
  await tick()
  const ruleLines = Array.from({ length: 201 }, (_, i) => `test ${i}`)
  for (const field of edit.renderSettings().filter(n => n.type === 'textarea')) {
    field.props.onChange({ target: { value: ruleLines.join('\n') } })
    byLabel(edit.renderSettings(), '保存规则').props.onClick()
    check(texts(edit.renderSettings()).some(t => t.includes('未保存')) && edit.posts.filter(p => p.body).length === 1, 'oversized rule set stays in the editor without posting')
    field.props.onChange({ target: { value: ruleLines.slice(0, 200).join('\n') } })
  }
  byLabel(edit.renderSettings(), '保存规则').props.onClick()
  check(edit.posts.at(-1).body?.ask.length === 200 && edit.posts.at(-1).body?.allow.length === 200, 'both rule sets save at the exact limit')
  const saving = deferred()
  let replyToSave = saving.promise
  const editor = makeContext(undefined, false, ({ url, body }) => {
    if (url.includes('/rules')) return body ? replyToSave : reply({ ok: true, ask: [], allow: [] })
  })
  editor.renderSettings()
  await tick()
  const submitRules = byLabel(editor.renderSettings(), '保存规则')
  submitRules.props.onClick()
  submitRules.props.onClick()
  check(editor.posts.filter(p => p.body).length === 1 && byLabel(editor.renderSettings(), '保存规则').props.disabled, 'a pending rules save cannot post twice')
  check(editor.renderSettings().filter(n => n.type === 'textarea').every(n => n.props.disabled), 'the editor locks the submitted snapshot until acknowledged')
  saving.resolve(reply({ ok: false }))
  await tick()
  check(texts(editor.renderSettings()).some(t => t.includes('保存失败')) && !byLabel(editor.renderSettings(), '保存规则').props.disabled, 'HTTP 200 without a positive rules acknowledgement offers a retry')
  replyToSave = reply({ ok: true })
  byLabel(editor.renderSettings(), '保存规则').props.onClick()
  await tick()
  check(texts(editor.renderSettings()).some(t => t.includes('已保存')), 'a confirmed retry reports success')
  editor.renderSettings().find(n => n.type === 'textarea').props.onChange({ target: { value: 'write notes.md' } })
  check(texts(editor.renderSettings()).some(t => t.includes('未保存')) && !texts(editor.renderSettings()).some(t => t.includes('已保存')), 'editing clears stale success feedback')
  const badRules = makeContext(undefined, false, ({ url }) => url.includes('/rules') ? reply({ ok: true, allow: [] }) : undefined)
  badRules.renderSettings()
  await tick()
  settings = badRules.renderSettings()
  byLabel(settings, '保存规则').props.onClick()
  check(byLabel(settings, '保存规则').props.disabled && texts(settings).some(t => t.includes('读取规则失败')) && !badRules.posts.some(post => post.body), 'malformed GET leaves rules disabled and shows the failure')
  const storageRoute = '/api/auto-approve-lite/storage'
  const directories = { ok: true, directories: [
    { path: 'C:\\配置 目录\\插件', files: [{ kind: 'armed', name: 'custom-state.json' }, { kind: 'records', name: '<会话哈希>.json' }] },
    { path: '/custom/审批规则', files: [{ kind: 'rules', name: 'my-rules.yaml' }] },
    { path: '/custom/日志', files: [{ kind: 'debug', name: 'instance.log' }] },
  ] }
  let storageReply = reply({ ok: true, directories: [{ path: '/incomplete' }] })
  const dirs = makeContext(undefined, false, ({ url }) => url === storageRoute ? storageReply : undefined)
  const reads = () => dirs.posts.filter(request => request.url === storageRoute)
  const withLabel = (nodes, label) => nodes.find(n => n.props['aria-label'] === label)
  check(!reads().length, 'does not request storage paths on plugin activation')
  dirs.renderSettings()
  await tick()
  let storagePage = dirs.renderSettings()
  check(storagePage.some(n => n.props.role === 'alert' && n.children.includes('读取宿主目录失败。')) && !storagePage.some(n => n.props.readOnly), 'incomplete Host paths show a retry instead of guessed directories')
  storageReply = reply(directories)
  storagePage.find(n => n.children.includes('重新读取目录')).props.onClick()
  dirs.renderSettings()
  await tick()
  storagePage = dirs.renderSettings()
  const copied = []
  dirs.navigator.clipboard = { writeText: async value => { copied.push(value) } }
  const labels = ['会话自动审批状态、审批记录目录', '审批规则目录', '调试日志目录']
  check(storagePage.filter(n => n.props.readOnly).length === directories.directories.length, 'co-located files share a single path field')
  for (const [index, { path: value, files }] of directories.directories.entries()) {
    const label = labels[index]
    const group = storagePage.find(n => n.props.key === value)
    check(flatten(group).filter(n => n.type === 'code').map(n => n.children[0]).join('|') === files.map(f => f.name).join('|'), `${label} lists its configured basenames or record pattern`)
    const field = withLabel(storagePage, label)
    let selected = false
    field.props.onFocus({ currentTarget: { select () { selected = true } } })
    check(field.type === 'input' && field.props.readOnly && !field.props.disabled && selected && field.props.value === value, `${label} shows the exact Host path for manual copy`)
    await withLabel(storagePage, `复制${label}`).props.onClick()
    check(copied.at(-1) === value && dirs.renderSettings().some(n => n.props.role === 'status' && n.children.includes(`已复制${label}。`)), `copy button writes ${label} verbatim and announces success`)
  }
  dirs.navigator.clipboard = { writeText: () => Promise.reject(new Error('clipboard denied')) }
  const guide = texts(storagePage).join(' ')
  check(['64 位十六进制', '.json.<UUID>.tmp', '待保存副本', '停用或卸载', 'localStorage', 'dsh-auto-approve-lite/', '不同端口'].every(part => guide.includes(part)), 'manual cleanup guide identifies owned disk files, pending records and origin-scoped storage')
  await withLabel(storagePage, `复制${labels[0]}`).props.onClick()
  check(dirs.renderSettings().some(n => n.props.role === 'status' && String(n.children).includes('系统复制快捷键')), 'clipboard rejection offers a manual copy instruction')
  check(reads().length === 2 && reads().every(request => request.body === undefined), 'only opening settings and explicitly retrying read the storage route')
  dirs.unmount()
  const delayedPaths = deferred()
  storageReply = delayedPaths.promise
  dirs.renderSettings()
  dirs.unmount()
  storageReply = failure
  delayedPaths.resolve(reply(directories))
  await tick()
  check(!withLabel(dirs.renderSettings(), labels[0]), 'closing settings discards a late path response')

  const abandonedRead = deferred()
  const reopened = makeContext(undefined, false, ({ url }) => {
    if (url.includes('/rules')) return abandonedRead.promise
  })
  reopened.renderSettings()
  reopened.unmount()
  abandonedRead.resolve(reply({ ok: true, allow: ['stale rule'], ask: [] }))
  await tick()
  check(byLabel(reopened.renderSettings(), '保存规则').props.disabled, 'a read from a closed editor cannot populate the reopened editor')

  let hostUnavailable = true
  const quota = makeContext(undefined, false, ({ url, body }) => {
    if (hostUnavailable && url === RECORDS && body) return failure
  })
  quota.failRecordWrites(true)
  quota.setPending('s1', approval(quota, 'quota'))
  await tick()
  const quotaView = quota.renderRecords('s1')
  check(texts(quotaView).some(t => t.includes('刷新页面可能丢失')) && texts(quotaView).some(t => t.includes('共 1 条')), 'Host and browser storage failure leaves the unsaved row visible in memory')
  quota.failRecordWrites(false)
  hostUnavailable = false
  quota.setPending('s1', approval(quota, 'recover'))
  await tick()
  check(quota.records('s1').length === 2 && !flatten(quota.renderRecords('s1')).some(n => n.props.role === 'alert'), 'the next successful save persists all rows and clears the warning')

  // A distinct browser origin has no local history, but reads the same Host ledger.
  const hostLedger = new Map([['s1', new Map([['same', row('same', { tool: 'live tool', note: 'live outcome' })]])]])
  const firstOrigin = makeContext({ [LEGACY]: JSON.stringify({
    s1: [row('same', { note: 'stale outcome' }), row('imported', { tool: 'imported tool' }), { at: 1, tool: 'bad row' }],
    'background/session': [row('background', { tool: 'background tool' })],
  }) }, false, undefined, hostLedger)
  await tick()
  check(firstOrigin.records('s1').length === 2 && firstOrigin.records('s1').some(entry => entry.note === 'live outcome'), 'legacy migration imports absent keys and keeps the live outcome')
  check(firstOrigin.records('background/session').length === 1 && firstOrigin.stored(LEGACY, 'background/session').length === 0, 'migrates legacy history for sessions absent from the UI and retires it after acknowledgement')
  check(firstOrigin.stored(LEGACY, 's1').length === 1 && firstOrigin.stored(LEGACY, 's1')[0].tool === 'bad row', 'migration keeps invalid legacy rows without blocking valid rows')
  const freshOrigin = makeContext(undefined, false, undefined, hostLedger)
  freshOrigin.renderRecords('s1')
  await tick()
  check(texts(freshOrigin.renderRecords('s1')).includes('imported tool') && texts(freshOrigin.renderRecords('s1')).includes('live outcome'), 'a fresh origin reads the conversation’s canonical ledger without legacy storage')
  const nonCurrent = freshOrigin.renderRecords('background/session')
  await tick()
  check(!texts(nonCurrent).includes('background tool') && texts(freshOrigin.renderRecords('background/session')).includes('background tool'), 'opening a noncurrent session’s records loads its own Host ledger')

  // The Host can commit before a response is lost; retries are insert-only by key.
  const retriedHost = new Map()
  const retrySeed = { [LEGACY]: JSON.stringify({ s1: [row('lost-ack')], s2: [row('s2-ok')] }) }
  const noAck = makeContext(retrySeed, false, ({ url, body }) => {
    if (url !== RECORDS || !body?.migration || body.sessionId !== 's1') return
    retriedHost.set('s1', new Map(body.entries.map(entry => [entry.key, entry])))
    return reply({ ok: false })
  }, retriedHost)
  await tick()
  check(noAck.stored(LEGACY, 's1').length === 1 && noAck.stored(LEGACY, 's2').length === 0, 'a 200 without ok:true keeps the failed session’s legacy rows while retiring successful sessions')
  retriedHost.get('s1').set('lost-ack', row('lost-ack', { note: 'newer after initial commit' }))
  const retryMigration = makeContext(noAck.storage, false, undefined, retriedHost)
  await tick()
  check(retryMigration.records('s1').length === 1 && retryMigration.records('s1')[0].note === 'newer after initial commit' && !retryMigration.storage.has(LEGACY), 'reloading after a lost migration acknowledgement retries safely and clears local history')

  // An unconfirmed normal update must replay as an upsert even when its key already exists.
  const replayHost = new Map()
  let rejectUpdates = false
  const pendingWrite = makeContext(undefined, false, ({ url, body }) => {
    if (rejectUpdates && url === RECORDS && body) return failure
  }, replayHost)
  pendingWrite.setPending('s1', approval(pendingWrite, 'outbox'))
  await tick()
  rejectUpdates = true
  await byLabel(chip(pendingWrite), '只这一次').props.onClick()
  await tick()
  check(pendingWrite.records('s1')[0].note === '' && pendingWrite.stored(OUTBOX, 's1')[0]?.note.includes('只放行这一次'), 'failed live upsert retains the latest outcome in a separate local outbox')
  const resumed = makeContext(pendingWrite.storage, false, undefined, replayHost)
  await tick()
  check(resumed.records('s1').length === 1 && resumed.records('s1')[0].note.includes('只放行这一次') && !resumed.storage.has(OUTBOX), 'replays an unconfirmed same-key outcome as a normal upsert and retires it after acknowledgement')

  const staleRead = deferred()
  const firstWrite = deferred()
  const journalUpdate = deferred()
  let stallFirstRead = true
  let stallFirstPost = true
  const concurrentHost = new Map()
  const concurrent = makeContext(undefined, false, ({ url, body }) => {
    if (url.startsWith(RECORDS + '?') && stallFirstRead) { stallFirstRead = false; return staleRead.promise }
    if (url === RECORDS && body && stallFirstPost) {
      stallFirstPost = false
      return firstWrite.promise.then(() => {
        concurrentHost.set('s1', new Map(body.entries.map(entry => [entry.key, entry])))
        return reply({ ok: true })
      })
    }
    if (url.includes('/journal')) return journalUpdate.promise
  }, concurrentHost)
  concurrent.setPending('s1', approval(concurrent, 'same-key', { callId: 'call-one', toolName: 'in-flight tool' }))
  await byLabel(chip(concurrent), '只这一次').props.onClick()
  staleRead.resolve(reply({ ok: true, entries: [] }))
  await tick()
  check(texts(concurrent.renderRecords('s1')).some(t => t.includes('只放行这一次')), 'GET overlays the latest pending outcome without replacing it with stale Host history')
  const pendingPosts = () => concurrent.posts.filter(post => post.url === RECORDS && post.body)
  check(pendingPosts().length === 1 && concurrent.stored(OUTBOX, 's1').length === 1, 'serializes same-session writes while the first version awaits acknowledgement')
  firstWrite.resolve()
  await tick()
  journalUpdate.resolve(reply({ ok: true, entries: [{ callId: 'call-one', command: 'Get-Location' }] }))
  await tick()
  check(concurrent.records('s1').length === 1 && concurrent.records('s1')[0].command === 'Get-Location' && concurrent.records('s1')[0].note.includes('只放行这一次'), 'command enrichment upserts the same row without reverting the approved outcome')
  check(pendingPosts().length === 3 && !concurrent.storage.has(OUTBOX), 'each successful update retires its exact pending snapshot without extra writes')

  const detachedRead = deferred()
  let recordsReads = 0
  const detachedLedger = makeContext(undefined, false, ({ url }) => {
    if (!url.startsWith(RECORDS + '?')) return
    if (++recordsReads === 1) return detachedRead.promise
    return reply({ ok: true, entries: [row('fresh', { tool: 'reattached tool' })] })
  })
  detachedLedger.emitRemoved('s1')
  detachedLedger.emitAdded('s1')
  await tick()
  detachedRead.resolve(reply({ ok: true, entries: [row('stale', { tool: 'detached tool' })] }))
  await tick()
  const reattachedText = texts(detachedLedger.renderRecords('s1'))
  check(reattachedText.includes('reattached tool') && !reattachedText.includes('detached tool'), 'a stale GET from before detachment cannot replace reattached history')

  console.log(failures.length === 0 ? 'ALL PASS' : 'FAILURES: ' + failures.join(' | '))
  if (failures.length !== 0) process.exitCode = 1
}

main().catch((error) => { console.error(error); process.exit(1) })
