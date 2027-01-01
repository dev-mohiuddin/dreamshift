// The connector gateway (lib/gateway.mjs): a client's notifications/cancelled reaches the local connector with the
// request id the gateway gave that call, and one client's cancel does not stop another client's call.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckgw-cancel-')))
process.env.HOME = root
process.env.TASKDESK_KIT_HOME = path.join(root, '.config', 'taskdesk')
process.env.TASKDESK_KIT_SECRETS = 'file'
const gw = await import('../lib/gateway.mjs')
const { until } = await import('../../server/testuntil.ts')

const TOKEN = 'gw-test-token-0123456789'
const LOG = path.join(root, 'calls.log')
const server = path.join(root, 'slow-mcp.mjs')
fs.writeFileSync(
  server,
  `import fs from 'node:fs'
import readline from 'node:readline'
const log = ${JSON.stringify(LOG)}
const out = m => process.stdout.write(JSON.stringify(m) + '\\n')
const waiting = new Map()
readline.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  if (m.method === 'notifications/cancelled') {
    fs.appendFileSync(log, 'cancelled ' + m.params.requestId + '\\n')
    const w = waiting.get(m.params.requestId)
    if (!w) return
    clearTimeout(w.timer)
    waiting.delete(m.params.requestId)
    return out({ jsonrpc: '2.0', id: m.params.requestId, error: { code: -32800, message: 'cancelled' } })
  }
  if (m.id === undefined) return
  if (m.method === 'initialize') return out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'slow', version: '1' } } })
  if (m.method === 'tools/call') {
    fs.appendFileSync(log, 'start ' + m.id + '\\n')
    const timer = setTimeout(() => {
      waiting.delete(m.id)
      fs.appendFileSync(log, 'done ' + m.id + '\\n')
      out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'finished' }] } })
    }, 400)
    waiting.set(m.id, { timer })
    return
  }
  out({ jsonrpc: '2.0', id: m.id, result: {} })
})
`,
)

const listening = s => new Promise(r => (s.listening ? r() : s.once('listening', r)))
async function start() {
  const dir = fs.mkdtempSync(path.join(root, 'own-'))
  fs.writeFileSync(path.join(dir, 'connectors.json'), JSON.stringify({ connectors: { slow: { type: 'stdio', command: 'x' } } }))
  fs.writeFileSync(path.join(dir, 'secrets.json'), JSON.stringify({ taskdesk: { TASKDESK_KIT_GATEWAY_TOKEN: TOKEN } }))
  const g = gw.serve({ hosts: ['127.0.0.1'], port: 0, single: { name: 'alice', dir }, log: () => {}, runCommand: () => [process.execPath, server] })
  await listening(g.servers[0])
  return { g, url: `http://127.0.0.1:${g.servers[0].address().port}/u/alice/mcp/slow` }
}
const post = (url, body, headers = {}) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${TOKEN}`, ...headers }, body: JSON.stringify(body) })
const seen = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '')

async function open(url) {
  const r = await post(url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } } })
  const session = r.headers.get('mcp-session-id')
  assert.equal((await post(url, { jsonrpc: '2.0', method: 'notifications/initialized' }, session ? { 'mcp-session-id': session } : {})).status, 202)
  return session
}

test('a cancelled call reaches the connector and does not run to the end', async () => {
  fs.rmSync(LOG, { force: true })
  const { g, url } = await start()
  try {
    await open(url)
    const call = post(url, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wait', arguments: {} } }).then(r => r.json())
    await until('the connector started the call', () => seen().includes('start '))
    const cancel = await post(url, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2, reason: 'stop' } })
    assert.equal(cancel.status, 202)
    await until('the connector hears the cancel', () => seen().includes('cancelled '))
    const answer = await call
    assert.equal(answer.error?.message, 'cancelled')
    assert.equal(seen().includes('done '), false, 'the cancelled call does not finish')
    assert.match(seen(), /cancelled g\d+/)
  } finally {
    await g.close()
  }
})

test('a cancel stops only the call of that session, even when both clients used the same request id', async () => {
  fs.rmSync(LOG, { force: true })
  const { g, url } = await start()
  try {
    const a = await open(url)
    const b = await open(url)
    const ha = a ? { 'mcp-session-id': a } : {}
    const hb = b ? { 'mcp-session-id': b } : {}
    const callA = post(url, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'wait', arguments: {} } }, ha).then(r => r.json())
    const callB = post(url, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'wait', arguments: {} } }, hb).then(r => r.json())
    await until('both calls started', () => seen().split('\n').filter(l => l.startsWith('start ')).length === 2)
    assert.equal((await post(url, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } }, ha)).status, 202)
    const [ra, rb] = await Promise.all([callA, callB])
    assert.equal(ra.error?.message, 'cancelled')
    assert.equal(rb.result?.content?.[0]?.text, 'finished')
    assert.equal(seen().split('\n').filter(l => l.startsWith('cancelled ')).length, 1)
  } finally {
    await g.close()
  }
})

test('a cancel for a request that is not running leaves the other call alone', async () => {
  fs.rmSync(LOG, { force: true })
  const { g, url } = await start()
  try {
    await open(url)
    const call = post(url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'wait', arguments: {} } }).then(r => r.json())
    await until('the connector started the call', () => seen().includes('start '))
    assert.equal((await post(url, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } })).status, 202)
    const answer = await call
    assert.equal(answer.result?.content?.[0]?.text, 'finished')
    assert.equal(seen().includes('cancelled '), false)
  } finally {
    await g.close()
  }
})
