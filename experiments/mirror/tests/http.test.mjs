import { test } from 'node:test'
import assert from 'node:assert/strict'
import { admitted } from '../agent/http.mjs'

test('required routes use the WebServer Peer, or admit once on older Hosts', () => {
  const req = {}
  const res = { writeHead(status) { this.status = status }, end() { this.ended = true } }
  assert.equal(admitted({ get: () => assert.fail('duplicate admission') }, req, res, {}), true)
  const ctx = { get: name => {
    assert.equal(name, 'connection')
    return { admit: request => request === req ? { peer: {} } : { rejection: 401 } }
  } }
  assert.equal(admitted(ctx, req, res), true)
  assert.equal(admitted(ctx, {}, res), false)
  assert.equal(res.status, 401)
  assert.ok(res.ended)
})
