import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:net'
import { chooseConnectLocalAddress, probeTcp } from '../../transport/daemon.mjs'

test('chooseConnectLocalAddress stays on the fast path when direct connect succeeds', async () => {
  const seen = []
  const local = await chooseConnectLocalAddress(4321, '127.0.0.2', {
    probe: async (opts) => { seen.push(opts); return true },
  })
  assert.equal(local, undefined)
  assert.deepEqual(seen, [{ host: '127.0.0.2', port: 4321 }])
})

test('chooseConnectLocalAddress switches to localAddress 127.0.0.2 when direct connect fails (Consomme)', async () => {
  const seen = []
  const local = await chooseConnectLocalAddress(4321, '127.0.0.2', {
    probe: async (opts) => { seen.push(opts); return opts.localAddress === '127.0.0.2' },
    timeoutMs: 50,
  })
  assert.equal(local, '127.0.0.2')
  assert.deepEqual(seen, [
    { host: '127.0.0.2', port: 4321 },
    { host: '127.0.0.2', port: 4321, localAddress: '127.0.0.2' },
  ])
})

test('probeTcp times out cleanly when a reply is dropped and binds localAddress 127.0.0.2 on lo', async () => {
  let destroyed = false
  const stalled = await probeTcp({ host: '127.0.0.2', port: 1 }, 30, () => {
    const fake = new EventEmitter()
    fake.destroy = () => { destroyed = true }
    return fake
  })
  assert.equal(stalled, false)
  assert.equal(destroyed, true)

  const seenRemote = []
  const srv = createServer((s) => { seenRemote.push(s.remoteAddress); s.end() })
  await new Promise((r) => srv.listen(0, '127.0.0.2', r))
  try {
    const { port } = srv.address()
    const ok = await probeTcp({ host: '127.0.0.2', port, localAddress: '127.0.0.2' }, 1000)
    assert.equal(ok, true)
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(seenRemote, ['127.0.0.2'])
  } finally {
    await new Promise((r) => srv.close(r))
  }
})
