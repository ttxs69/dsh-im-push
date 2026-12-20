import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, inject, WITHDRAWN_SECTIONS } from '../src/task-preset.ts'

type Section = { name: string; order: number; text: string }

/** Root sections plus the preset layer, resolved nearest-scope-last like dsh-system-prompt. */
function prompt(root: Section[], contexts: string[]) {
  const layers: Section[][] = [root, []]
  let suppressed = 0
  const orders: Record<string, number> = { PLAN_POLICY: 500, TEAM_POLICY: 600, FILE_REFERENCE: 900, TOOL_PTY: 1700, TOOL_PTY_PANEL: 1710, TOOL_SESSION_QUERY: 2300, TOOL_COMPUTER_USE: 3000, DELIVERABLE_FILE_REFERENCES: 9000, HARNESS_SOURCE: 10000, WEB_SURFACE: 10100 }
  const disposers: (() => void)[] = []
  const systemPrompt = {
    getSectionOrder: (name: string) => orders[name]!,
    section(section: Section) {
      const layer = layers[layers.length - 1]!
      layer.push(section)
      return () => { layer.splice(layer.indexOf(section), 1) }
    },
    suppressRuntimeContext() {
      suppressed++
      return () => { suppressed-- }
    },
  }
  return {
    disposers,
    ctx: { systemPrompt, effect: (body: () => () => void) => disposers.push(body()) },
    /** What the model reads: latest registration per name, empty text withdrawn, optional context unless suppressed. */
    assemble: () => ({
      sections: [...new Map(layers.flat().map(s => [s.name, s])).values()].filter(s => s.text !== '').sort((a, b) => a.order - b.order).map(s => s.text),
      contexts: suppressed > 0 ? [] : contexts,
    }),
  }
}

const body = (name: string) => `BODY OF ${name}`
const root = (names: string[]): Section[] => [
  { name: 'harness:identity', order: -1000, text: 'You are an AI agent powered by DeepSeek Harness.' },
  { name: 'deployment:persona-prefix', order: 0, text: 'You are a coding agent.' },
  ...names.map(name => ({ name, order: 1000, text: body(name) })),
]

test('withdraws every listed section and keeps the identity sentence', () => {
  const names = WITHDRAWN_SECTIONS.map(s => s.name)
  const p = prompt(root(names), ['Current working directory: /x.'])
  assert.equal(inject.join(), 'systemPrompt')
  // Control: without the plugin every one of them reaches the model.
  for (const name of names) assert.ok(p.assemble().sections.includes(body(name)), name)
  apply(p.ctx)
  const { sections, contexts } = p.assemble()
  for (const name of names) assert.ok(!sections.includes(body(name)), name)
  assert.deepEqual(sections, ['You are an AI agent powered by DeepSeek Harness.', 'You are a coding agent.'])
  assert.deepEqual(contexts, [])
})

test('each override is released with the preset scope', () => {
  const p = prompt(root(['team:policy']), ['ctx'])
  apply(p.ctx)
  assert.equal(p.disposers.length, WITHDRAWN_SECTIONS.length + 1)
  for (const dispose of p.disposers) dispose()
  const { sections, contexts } = p.assemble()
  assert.ok(sections.includes(body('team:policy')))
  assert.deepEqual(contexts, ['ctx'])
})
