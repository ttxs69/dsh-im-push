import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scheduleIdOf, textOf, TurnTracker } from '../src/turn.ts'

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
  assert.equal(tr.observe(s, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'first' }, { type: 'tool', name: 'x' }] }, usage: { inputTokens: 10 } } }), undefined)
  assert.equal(tr.observe(s, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'final' }] }, usage: { inputTokens: 20 } } }), undefined)
  const out = tr.observe(s, { type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } })
  assert.ok(out)
  assert.equal(out.text, 'final')
  assert.equal(out.inputTokens, 30)
  assert.equal(out.turn, 7)
  assert.equal(out.scheduleId, 'schedule-abc')
  assert.equal(tr.observe(s, { type: 'turn/end', data: { reason: { kind: 'completed' } } }), undefined, 'no state after end')
})

test('interrupted turns charge tokens but carry no text; foreign sessions yield nothing', () => {
  const tr = new TurnTracker('p')
  assert.equal(tr.observe(foreign, { type: 'turn/end', data: { reason: { kind: 'completed' } } }), undefined)
  assert.equal(tr.observe(child, { type: 'turn/end', data: { reason: { kind: 'completed' } } }), undefined)
  tr.observe(s, { type: 'turn/start', data: { turn: 1 } })
  tr.observe(s, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'half' }] }, usage: { inputTokens: 77 } } })
  const out = tr.observe(s, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } })
  assert.ok(out)
  assert.equal(out.completed, false)
  assert.equal(out.text, '')
  assert.equal(out.inputTokens, 77)
})

test('helpers', () => {
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }, { type: 'image' }]), 'ab')
  assert.equal(textOf('str'), '')
  assert.equal(scheduleIdOf(reminder('schedule-1f')), 'schedule-1f')
  assert.equal(scheduleIdOf('nope'), undefined)
})
