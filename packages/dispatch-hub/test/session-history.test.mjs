/**
 * 0.4.0 removed the legacy `session/page` / `session/history` RPCs; the
 * history reader must call `session.events` and keep its cursor retry.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createSessionOps } from '../lib/session-ops.js'

test('readHistory calls session.events and retries with the host-reported cursor', async () => {
  const calls = []
  const rpc = async (method, payload) => {
    calls.push({ method, payload: { ...payload } })
    if (calls.length === 1) {
      throw new Error('session history cut 9007199254740991 exceeds 42')
    }
    return { records: [{ type: 'turn/end', seq: 42 }], hasMore: false }
  }
  const ops = createSessionOps({ rpc, ctx: {} })
  const result = await ops.readHistory('session-1', 25)

  assert.equal(calls.length, 2)
  assert.equal(calls[0].method, 'session.events')
  assert.deepEqual(calls[0].payload, {
    address: { kind: 'session', sessionId: 'session-1' },
    throughSeq: Number.MAX_SAFE_INTEGER,
    maxMessages: 25,
  })
  assert.equal(calls[1].method, 'session.events')
  assert.equal(calls[1].payload.throughSeq, 42)
  assert.deepEqual(result, { events: [{ type: 'turn/end', seq: 42 }], hasMore: false })
})

test('readHistory surfaces a missing-endpoint error instead of retrying an old method', async () => {
  const calls = []
  const rpc = async (method) => {
    calls.push(method)
    const error = new Error('/api/session.events and /api/session/events: not found or unsupported payload envelope')
    error.code = 'endpoint-unavailable'
    throw error
  }
  const ops = createSessionOps({ rpc, ctx: {} })
  await assert.rejects(() => ops.readHistory('session-1', 25), /not found or unsupported payload envelope/)
  assert.deepEqual(calls, ['session.events'])
})
