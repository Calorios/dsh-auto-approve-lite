// Optional integration check, run with the DSH 0.4 Desktop Node runtime.
// No profile, network listener, live agent, tool execution or UI rendering.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const fromDSH = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
const { Context, Service } = fromDSH('@deepseek-ai/cordis')
const { getDshRuntimeVersion, evaluatePluginCompatibility } = fromDSH('@deepseek-ai/dsh-app-boot')
const { CommandRuntime } = fromDSH('@deepseek-ai/dsh-commands')
const { ApprovalService } = fromDSH('@deepseek-ai/dsh-user-approval')
const { parsePatch } = fromDSH('@deepseek-ai/dsh-fs-patch')
const connection = fromDSH('@deepseek-ai/dsh-client-connection')
const root = path.resolve(__dirname, '..')
const turn = () => new Promise(resolve => setImmediate(resolve))

function compatibility () {
  const manifest = require('../package.json')
  const runtime = getDshRuntimeVersion()
  assert.equal(evaluatePluginCompatibility(manifest), undefined)
  for (const version of Object.keys(manifest.dsh.compatibility.dshReleases)) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version)
  }
  for (const version of ['0.2.1', '0.4.0-rc.1', '0.5.0-alpha.1', '0.5.0']) {
    assert.ok(evaluatePluginCompatibility(manifest, {}, version)?.requirements['engines.dsh'], version)
  }
  console.log('PASS DSH', runtime, 'manifest compatibility without exemptions')
}

async function host (state) {
  process.env.AUTO_APPROVE_LITE_ARMED = path.join(state, 'armed.json')
  process.env.AUTO_APPROVE_LITE_RULES = path.join(state, 'rules.json')
  process.env.AUTO_APPROVE_LITE_RECORDS = path.join(state, 'records')
  process.env.AUTO_APPROVE_LITE_DEBUG = '0'
  const plugin = require('../lib/index.js')
  const ctx = new Context()
  const session = { id: 'runtime-test', header: { cwd: root }, append () {} }
  const agent = { session, id: session.id }
  ctx.provide('tools', {})
  ctx.provide('sessionProjections', { register: definition => ({ stateOf: () => definition.init() }) })
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  const fiber = await ctx.plugin(plugin)
  let carrier = await ctx.plugin(connection, {})
  await turn()
  const fetch = (endpoint, body) => {
    const service = ctx.get('connection')
    const url = 'http://127.0.0.1/api/auto-approve-lite/' + endpoint
    const request = new Request(url, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
    return service.createSharedFetchHandler('/api').fetch(request, service.browserPeer)
  }
  const arm = 'arm?sessionId=' + session.id
  const result = await ctx.get('commands').execute(agent, '/autoapprove on low', [], new AbortController().signal)
  assert.equal(result?.result.kind, 'success')
  assert.deepEqual(await (await fetch(arm)).json(), { ok: true, level: 'low' })
  const input = ['*** Begin Patch', '*** Update File: guide.md', '*** Move to: ../Notes/guide.md', '@@', '-one', '+two', '*** End Patch'].join('\r\n')
  const [op] = parsePatch(input)
  const gate = (name, args) => ctx.waterfall('tools/pre-execute', { agent, name, arguments: args }, () => ({ kind: 'allow' }))
  assert.match((await gate('apply_patch', { input })).reason, /\[outside\]/)
  assert.equal((await gate('write', { file_path: 'guide.md', content: '/help' })).kind, 'allow')
  const journal = await (await fetch('journal?sessionId=' + session.id)).json()
  assert.equal(journal.entries[0].command, `apply_patch ${op.path} ${op.moveTo}`)
  assert.equal(journal.entries[1].command, 'write guide.md')
  for (const endpoint of ['rules', 'storage', 'records?sessionId=' + session.id]) {
    assert.equal((await (await fetch(endpoint)).json()).ok, true, endpoint)
  }
  await carrier.dispose()
  carrier = await ctx.plugin(connection, {})
  await turn()
  assert.equal((await (await fetch(arm)).json()).level, 'low')
  assert.equal((await (await fetch('arm', { sessionId: session.id, level: '' })).json()).level, null)
  await fiber.dispose()
  assert.equal((await fetch(arm)).status, 404)
  assert.equal(ctx.get('commands').find(agent, 'autoapprove'), undefined)
  await carrier.dispose()
  await ctx.fiber.dispose()
  console.log('PASS Host command, approval policy, waterfall, patch paths, five routes, replacement and disposal')
}

// Exercise actual Cordis dependency resolution; the stores and slot collectors
// below are data-only fixtures. No component or React hook is rendered.
async function client (mode, plugin) {
  const ctx = new Context()
  const slots = new Set()
  const listeners = new Set()
  const status = {
    getSnapshot: () => new Map(),
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
  }
  class Sessions extends Service {
    constructor (ctx) {
      super(ctx, 'uiSession')
      this.adapter = { current: { getSnapshot: () => ({}), subscribe: () => () => {} } }
      if (mode === 'inline') this.sessionStatus = status
    }
  }
  class Slots extends Service {
    constructor (ctx) { super(ctx, 'slots') }
    inject (key, mount) { mount() }
    register ({ id }) {
      assert.ok(!slots.has(id))
      slots.add(id)
      this.ctx.effect(() => () => slots.delete(id))
    }
  }
  ctx.provide('remote', { $on: () => () => {} })
  ctx.provide('sessions', {})
  await ctx.plugin(Sessions)
  await ctx.plugin(Slots)
  const provide = () => ctx.provide('uiSession:sessionStatus', status)
  let off = mode === 'ready' ? provide() : undefined
  const fiber = await ctx.plugin(plugin)
  if (mode === 'delayed') {
    assert.equal(slots.size, 0)
    off = provide()
  }
  await turn()
  assert.deepEqual([...slots], ['auto-approve-lite', 'auto-approve', 'auto-approve-log'])
  assert.equal(listeners.size, 1)
  if (off) {
    await off()
    await turn()
    assert.equal(listeners.size + slots.size, 0)
    provide()
    await turn()
    assert.equal(listeners.size, 1)
    assert.equal(slots.size, 3)
  }
  await fiber.dispose()
  assert.equal(listeners.size + slots.size, 0)
  await ctx.fiber.dispose()
  console.log('PASS Cordis client service lifecycle:', mode)
}

async function main () {
  compatibility()
  const state = fs.mkdtempSync(path.join(root, '.runtime-test-'))
  try {
    await host(state)
    let plugin
    globalThis.__ModuleLoader__ = { load: def => { plugin = def.factory(name => { assert.equal(name, 'react'); return {} }) } }
    try { require('../lib/client.js') } finally { delete globalThis.__ModuleLoader__ }
    for (const mode of ['inline', 'ready', 'delayed']) await client(mode, plugin)
  } finally {
    assert.equal(path.dirname(fs.realpathSync(state)), fs.realpathSync(root))
    fs.rmSync(state, { recursive: true })
  }
  console.log('ALL PASS')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
