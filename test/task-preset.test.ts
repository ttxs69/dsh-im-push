import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, inject, trimPresentation, WITHDRAWN_SECTIONS, type Presentation } from '../src/task-preset.ts'

type Section = { name: string; order: number; text: string }
type Prompt = { getSectionOrder(name: string): number; section(section: Section): () => void; suppressRuntimeContext(): () => void }

/** Root sections, the preset layer and an agent layer, resolved nearest-scope-last like dsh-system-prompt, then the assemble waterfall. */
function prompt(root: Section[], contexts: string[], agentLayer: Section[] = [], lifecycle = true) {
  const layers: Section[][] = [root, [], agentLayer]
  let suppressed = 0
  const orders: Record<string, number> = { PLAN_POLICY: 500, TEAM_POLICY: 600, FILE_REFERENCE: 900, TOOL_PTY: 1700, TOOL_PTY_PANEL: 1710, TOOL_SESSION_QUERY: 2300, TOOL_COMPUTER_USE: 3000, DELIVERABLE_FILE_REFERENCES: 9000, HARNESS_SOURCE: 10000, WEB_SURFACE: 10100 }
  const disposers: (() => void)[] = []
  const waterfalls: (((a: Presentation, c: unknown, next: () => Promise<Presentation>) => Promise<Presentation>))[] = []
  const systemPrompt: Prompt = {
    getSectionOrder: (name: string) => orders[name]!,
    section(section: Section) {
      const layer = layers[1]! // registrations made through the preset's ctx land in the preset layer
      layer.push(section)
      return () => { layer.splice(layer.indexOf(section), 1) }
    },
    suppressRuntimeContext() {
      suppressed++
      return () => { suppressed-- }
    },
  }
  const ctx = {
    systemPrompt,
    effect: (body: () => () => void) => disposers.push(body()),
    ...(lifecycle ? { on: (_event: 'system-prompt/assemble', listener: (a: Presentation, c: unknown, next: () => Promise<Presentation>) => Promise<Presentation>) => { waterfalls.push(listener); return () => { waterfalls.splice(waterfalls.indexOf(listener), 1) } } } : {}),
  }
  return {
    disposers,
    ctx,
    /** What the model reads after the waterfall. */
    assemble: async () => {
      const merged = [...new Map(layers.flat().map(s => [s.name, s])).values()].filter(s => s.text !== '').sort((a, b) => a.order - b.order)
      const assembly: Presentation = { sections: merged.map(({ name, text }) => ({ name, text })), contexts: suppressed > 0 ? [] : contexts, variables: {} }
      let chain = async () => assembly
      for (const w of [...waterfalls].reverse()) { const inner = chain; chain = () => w(assembly, {}, inner) }
      return chain()
    },
  }
}

const body = (name: string) => `BODY OF ${name}`
const names = WITHDRAWN_SECTIONS.map(s => s.name)
const texts = async (p: ReturnType<typeof prompt>) => (await p.assemble()).sections.map(s => s.text)

test('without the plugin every listed section reaches the model', async () => {
  const p = prompt([{ name: 'harness:identity', order: -1000, text: 'You are an AI agent.' }, ...names.map(name => ({ name, order: 1000, text: body(name) }))], ['ctx'])
  for (const name of names) assert.ok((await texts(p)).includes(body(name)), name)
  assert.deepEqual((await p.assemble()).contexts, ['ctx'])
})

test('withdraws every listed section, keeps other sections and the identity sentence, suppresses runtime context', async () => {
  const p = prompt([{ name: 'harness:identity', order: -1000, text: 'You are an AI agent.' }, ...names.map(name => ({ name, order: 1000, text: body(name) })), { name: 'tool:other', order: 50, text: 'OTHER' }], ['ctx'])
  apply(p.ctx)
  assert.equal(inject.join(), 'systemPrompt')
  assert.deepEqual(await texts(p), ['You are an AI agent.', 'OTHER'])
  assert.deepEqual((await p.assemble()).contexts, [])
})

test('a section the host registers on the agent\'s own scope is dropped by the assemble waterfall, whatever the listener order', async () => {
  const p = prompt([{ name: 'harness:identity', order: -1000, text: 'You are an AI agent.' }], [], [
    { name: 'computer-use:dsh-cua', order: 3000, text: 'macOS: accessibility tree operations …' },
    { name: 'context:file-reference', order: 900, text: body('context:file-reference') },
    { name: 'tool:other', order: 50, text: 'OTHER' },
  ])
  apply(p.ctx)
  assert.deepEqual(await texts(p), ['You are an AI agent.', 'OTHER'])
})

test('the waterfall registration is released with the preset scope', async () => {
  const p = prompt([], [], [{ name: 'computer-use:dsh-cua', order: 3000, text: body('computer-use:dsh-cua') }])
  apply(p.ctx)
  assert.equal(p.disposers.length, WITHDRAWN_SECTIONS.length + 2)
  assert.deepEqual(await texts(p), [])
  for (const dispose of p.disposers) dispose()
  assert.deepEqual(await texts(p), [body('computer-use:dsh-cua')])
})

test('trimPresentation leaves an assembly without listed sections as it was and copies the rest', () => {
  const untouched: Presentation = { sections: [{ name: 'tool:other', text: 'OTHER' }], contexts: [1], variables: { a: 'b' } }
  assert.equal(trimPresentation(untouched), untouched)
  const trimmed = trimPresentation({ ...untouched, sections: [...untouched.sections, { name: 'team:policy', text: '' }, { name: 'tool:pty', text: 'x' }] })
  assert.deepEqual(trimmed, untouched)
  assert.equal(untouched.sections.length, 1)
})

test('without scope events only the preset layer withdraws', async () => {
  const p = prompt([], [], [{ name: 'computer-use:dsh-cua', order: 3000, text: body('computer-use:dsh-cua') }], false)
  apply(p.ctx)
  assert.deepEqual(await texts(p), [body('computer-use:dsh-cua')])
})
