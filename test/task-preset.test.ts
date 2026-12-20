import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AGENT_SCOPE_SECTIONS, apply, inject, WITHDRAWN_SECTIONS } from '../src/task-preset.ts'

type Section = { name: string; order: number; text: string }
type Prompt = { getSectionOrder(name: string): number; section(section: Section): () => void; suppressRuntimeContext(): () => void }

/** Root sections plus the preset layer, resolved nearest-scope-last like dsh-system-prompt. */
function prompt(root: Section[], contexts: string[]) {
  const layers: Section[][] = [root, []]
  let suppressed = 0
  const orders: Record<string, number> = { PLAN_POLICY: 500, TEAM_POLICY: 600, FILE_REFERENCE: 900, TOOL_PTY: 1700, TOOL_PTY_PANEL: 1710, TOOL_SESSION_QUERY: 2300, TOOL_COMPUTER_USE: 3000, DELIVERABLE_FILE_REFERENCES: 9000, HARNESS_SOURCE: 10000, WEB_SURFACE: 10100 }
  const disposers: (() => void)[] = []
  const listeners = new Map<string, ((payload: { agent: Agent }) => unknown)[]>()
  const systemPrompt: Prompt = {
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
  type Agent = { ctx: { inject(deps: string[], body: (scope: { systemPrompt: Prompt }) => void): void } }
  return {
    disposers,
    ctx: {
      systemPrompt,
      effect: (body: () => () => void) => disposers.push(body()),
      on: (event: string, listener: (payload: { agent: Agent }) => unknown) => {
        listeners.set(event, [...(listeners.get(event) ?? []), listener])
        return () => { listeners.set(event, (listeners.get(event) ?? []).filter(l => l !== listener)) }
      },
    },
    /** What the model reads: latest registration per name, empty text withdrawn, optional context unless suppressed. */
    assemble: () => ({
      sections: [...new Map(layers.flat().map(s => [s.name, s])).values()].filter(s => s.text !== '').sort((a, b) => a.order - b.order).map(s => s.text),
      contexts: suppressed > 0 ? [] : contexts,
    }),
    /** A host like dsh-cua / dsh-file-reference-local: on agent/created it registers its section on the agent's own scope. */
    createAgent(hostSections: readonly string[], presetScope = true) {
      const own: Section[] = []
      const agent: Agent = { ctx: { inject: (_deps, body) => body({ systemPrompt: { ...systemPrompt, section: (s: Section) => { own.push(s); return () => { own.splice(own.indexOf(s), 1) } } } }) } }
      if (presetScope) layers.push(own)
      for (const l of listeners.get('agent/created') ?? []) l({ agent })
      for (const name of hostSections) agent.ctx.inject(['systemPrompt'], (scope) => scope.systemPrompt.section({ name, order: 1000, text: `BODY OF ${name}` }))
      return { agent, own, dispose: () => { for (const l of listeners.get('agent/disposed') ?? []) l({ agent }) } }
    },
  }
}

const body = (name: string) => `BODY OF ${name}`
const root = (names: readonly string[]): Section[] => [
  { name: 'harness:identity', order: -1000, text: 'You are an AI agent powered by DeepSeek Harness.' },
  { name: 'deployment:persona-prefix', order: 0, text: 'You are a coding agent.' },
  ...names.map(name => ({ name, order: 1000, text: body(name) })),
]
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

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

test('a section a host plugin registers on the agent\'s own scope is withdrawn there too, after the host\'s registration', async () => {
  const p = prompt(root(WITHDRAWN_SECTIONS.map(s => s.name)), [])
  apply(p.ctx)
  const a = p.createAgent(AGENT_SCOPE_SECTIONS)
  // The host's agent-scope registration shadows the preset-scope empty text: this is what v3-e2e saw.
  assert.deepEqual(p.assemble().sections.filter(s => s.startsWith('BODY OF ')).sort(), AGENT_SCOPE_SECTIONS.map(body).sort())
  await tick()
  assert.deepEqual(p.assemble().sections.filter(s => s.startsWith('BODY OF ')), [], 'withdrawn on the agent scope as well')
  assert.equal(a.own.filter(s => s.text === '' && AGENT_SCOPE_SECTIONS.includes(s.name)).length, AGENT_SCOPE_SECTIONS.length, 'registered through agent.ctx')
  assert.deepEqual(AGENT_SCOPE_SECTIONS.map(body), ['BODY OF context:file-reference', 'BODY OF computer-use:dsh-cua'])
})

test('no registration after the agent is disposed first; without an agent lifecycle only the preset layer withdraws', async () => {
  const p = prompt(root(AGENT_SCOPE_SECTIONS), [])
  apply(p.ctx)
  const a = p.createAgent([])
  a.dispose()
  await tick()
  assert.equal(a.own.length, 0)
  const bare = prompt(root(AGENT_SCOPE_SECTIONS), [])
  const { on: _on, ...ctx } = bare.ctx
  apply(ctx as unknown as typeof bare.ctx)
  bare.createAgent(AGENT_SCOPE_SECTIONS)
  await tick()
  assert.deepEqual(bare.assemble().sections.filter(s => s.startsWith('BODY OF ')).sort(), AGENT_SCOPE_SECTIONS.map(body).sort(), 'the host\'s agent-scope registration still wins there: the preset layer alone is not enough')
})
