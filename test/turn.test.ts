import assert from 'node:assert/strict'
import { test } from 'node:test'
import { textOf, TurnTracker } from '../src/turn.ts'

const s = { id: 's1', header: { agentPreset: 'p' } }
const foreign = { id: 's2', header: { agentPreset: 'other' } }
const child = { id: 's3', header: { agentPreset: 'p', origin: 'subagent' } }

const reminder = (id: string) => `[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: "${id}"\noccurrence_at: x\nreminder_prompt_json: …`

test('only managed sessions are tracked', () => {
  const tr = new TurnTracker('p')
  assert.equal(tr.manages(s), true)
  assert.equal(tr.manages(foreign), false)
  assert.equal(tr.manages(child), false)
  assert.equal(tr.manages(undefined), false)
})

test('completed turn yields last non-interrupted text and summed input tokens', () => {
  const tr = new TurnTracker('p')
  assert.equal(tr.observe(s, { type: 'turn/start', data: { turn: 7 } }), undefined)
  assert.equal(tr.observe(s, { type: 'user/message', data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: reminder('schedule-abc') }] } }), undefined)
  assert.equal(tr.observe(s, { type: 'assistant/message', data: { interrupted: true, message: { content: [{ type: 'text', text: 'ignore' }] }, usage: { inputTokens: 999 } } }), undefined)
  assert.equal(tr.observe(s, { type: 'assistant/message', data: { step: 1, message: { content: [{ type: 'text', text: 'first' }, { type: 'tool', name: 'x' }] }, usage: { inputTokens: 10 } } }), undefined)
  assert.equal(tr.observe(s, { type: 'assistant/message', data: { step: 2, message: { content: [{ type: 'text', text: 'final' }] }, usage: { inputTokens: 20 } } }), undefined)
  assert.equal(tr.inputSoFar('s1'), 30, 'while the turn runs the steps observed so far are what it has spent')
  assert.equal(tr.inputSoFar('s2'), 0, 'a session that is not tracked has spent nothing')
  const out = tr.observe(s, { type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } })
  assert.ok(out)
  assert.equal(out.text, 'final')
  assert.equal(out.inputTokens, 30)
  assert.equal(out.turn, 7)
  assert.equal(tr.observe(s, { type: 'turn/end', data: { reason: { kind: 'completed' } } }), undefined, 'no state after end')
})

test('interrupted turns charge tokens but carry no text; foreign sessions yield nothing', () => {
  const tr = new TurnTracker('p')
  assert.equal(tr.observe(foreign, { type: 'turn/end', data: { reason: { kind: 'completed' } } }), undefined)
  assert.equal(tr.observe(child, { type: 'turn/end', data: { reason: { kind: 'completed' } } }), undefined)
  tr.observe(s, { type: 'turn/start', data: { turn: 1 } })
  tr.observe(s, { type: 'assistant/message', data: { step: 1, message: { content: [{ type: 'text', text: 'half' }] }, usage: { inputTokens: 77 } } })
  const out = tr.observe(s, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } })
  assert.ok(out)
  assert.equal(out.completed, false)
  assert.equal(out.text, '')
  assert.equal(out.inputTokens, 77)
})

test('tokens follow the host caliber: attempt and message of one step count once, retries per step add up', () => {
  const tr = new TurnTracker('p')
  const usage = (inputTokens: number) => ({ usage: { inputTokens } })
  const stream = (inputTokens: number) => ({ stream: [{ type: 'text' }, { type: 'usage', usage: { inputTokens } }] })
  tr.observe(s, { type: 'turn/start', data: { turn: 1 } })
  tr.observe(s, { type: 'assistant/attempt', data: { turn: 1, step: 1, ...stream(100) } })
  tr.observe(s, { type: 'assistant/attempt', data: { turn: 1, step: 1, ...stream(300) } })
  tr.observe(s, { type: 'assistant/message', data: { step: 1, message: { content: [{ type: 'text', text: 'a' }] }, ...usage(300) } })
  tr.observe(s, { type: 'assistant/message', data: { step: 2, message: { content: [{ type: 'text', text: 'b' }] }, ...usage(50) } })
  const out = tr.observe(s, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(out?.inputTokens, 350)
  assert.equal(out?.text, 'b')
})

test('helpers', () => {
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }, { type: 'image' }]), 'ab')
  assert.equal(textOf('str'), '')
})
