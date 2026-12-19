import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dateKey, inQuiet, minuteOfDay, parseQuietHours } from '../src/quiet.ts'

test('parse', () => {
  assert.deepEqual(parseQuietHours('22:00-08:00'), { startMin: 1320, endMin: 480 })
  assert.deepEqual(parseQuietHours(' 9:30-17:00 '), { startMin: 570, endMin: 1020 })
  assert.equal(parseQuietHours(undefined), undefined)
  assert.equal(parseQuietHours('  '), undefined)
  assert.throws(() => parseQuietHours('2200-0800'))
  assert.throws(() => parseQuietHours('25:00-08:00'))
  assert.throws(() => parseQuietHours('08:00-08:00'))
})

test('date and minute in tz', () => {
  const ms = Date.UTC(2026, 11, 20, 16, 5, 0) // 00:05 next day in Hong Kong
  assert.equal(dateKey(ms, 'Asia/Hong_Kong'), '2026-12-21')
  assert.equal(minuteOfDay(ms, 'Asia/Hong_Kong'), 5)
  assert.equal(dateKey(ms, 'UTC'), '2026-12-20')
  assert.equal(minuteOfDay(ms, 'UTC'), 16 * 60 + 5)
})

test('quiet across midnight', () => {
  const r = parseQuietHours('22:00-08:00')!
  const at = (h: number, m = 0) => Date.UTC(2026, 11, 20, h, m)
  assert.equal(inQuiet(at(23), r, 'UTC'), true)
  assert.equal(inQuiet(at(3), r, 'UTC'), true)
  assert.equal(inQuiet(at(7, 59), r, 'UTC'), true)
  assert.equal(inQuiet(at(8), r, 'UTC'), false)
  assert.equal(inQuiet(at(12), r, 'UTC'), false)
  assert.equal(inQuiet(at(21, 59), r, 'UTC'), false)
  assert.equal(inQuiet(at(22), r, 'UTC'), true)
  assert.equal(inQuiet(at(12), undefined, 'UTC'), false)
})
