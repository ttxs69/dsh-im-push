/**
 * Preset-scoped prompt trimmer for task sessions (DESIGN-v3 1.2).
 *
 * Mounted as a child plugin of an agent preset. A preset revision is the parent
 * scope of every Agent bound to it, so a same-named section registered here is
 * nearer than the root one and wins; empty text withdraws the instruction.
 *
 * Two host plugins (dsh-cua, dsh-file-reference-local) go further: on
 * `agent/created` they register `computer-use:dsh-cua` and
 * `context:file-reference` on `agent.ctx`, the agent's own scope, which is nearer
 * than this preset. In that scope the latest registration wins, and this plugin
 * is mounted after them, so it registers the same empty sections on `agent.ctx`
 * too, one tick after creation (the agent cannot reach a model call before that).
 * The override lives and dies with the agent.
 */
export const name = 'task-preset'

export const inject = ['systemPrompt']

export interface ContextLike {
  systemPrompt: {
    getSectionOrder(name: string): number
    section(section: { name: string; order: number; text: string }): () => void
    suppressRuntimeContext(): () => void
  }
  effect(body: () => () => void): unknown
  /** Scope filter for `agent/created` / `agent/disposed`; absent in a host that gives the preset no agent lifecycle. */
  on?(event: 'agent/created' | 'agent/disposed', listener: (payload: { agent: AgentLike }) => void): () => void
}

export interface AgentLike {
  ctx: { inject(deps: string[], body: (scope: { systemPrompt: ContextLike['systemPrompt'] }) => void): unknown }
}

/** One root section a task session does not need: its runtime name and its central order slot. */
export const WITHDRAWN_SECTIONS: readonly { readonly name: string; readonly order: string }[] = [
  { name: 'timeline:planning', order: 'PLAN_POLICY' },
  { name: 'team:policy', order: 'TEAM_POLICY' },
  { name: 'context:file-reference', order: 'FILE_REFERENCE' },
  { name: 'tool:pty', order: 'TOOL_PTY' },
  { name: 'tool:pty-panel', order: 'TOOL_PTY_PANEL' },
  { name: 'tool:session-query', order: 'TOOL_SESSION_QUERY' },
  { name: 'computer-use:dsh-cua', order: 'TOOL_COMPUTER_USE' },
  { name: 'ui:deliverable-file-references', order: 'DELIVERABLE_FILE_REFERENCES' },
  { name: 'harness:source', order: 'HARNESS_SOURCE' },
  { name: 'app:web-surface', order: 'WEB_SURFACE' },
]

/** Sections a host plugin re-registers on the agent's own scope; withdrawn there as well. */
export const AGENT_SCOPE_SECTIONS: readonly string[] = ['context:file-reference', 'computer-use:dsh-cua']

/** The host calls this with the preset scope. Every registration goes through ctx.effect. */
export function apply(ctx: ContextLike): void {
  const empty = (systemPrompt: ContextLike['systemPrompt'], names: readonly string[]) => {
    for (const { name: section, order } of WITHDRAWN_SECTIONS) {
      if (!names.includes(section)) continue
      systemPrompt.section({ name: section, order: systemPrompt.getSectionOrder(order), text: '' })
    }
  }
  for (const { name: section, order } of WITHDRAWN_SECTIONS) {
    ctx.effect(() => ctx.systemPrompt.section({ name: section, order: ctx.systemPrompt.getSectionOrder(order), text: '' }))
  }
  ctx.effect(() => ctx.systemPrompt.suppressRuntimeContext())
  ctx.on?.('agent/created', ({ agent }) => {
    // Deferred one tick: host plugins register on the same event, and the latest
    // registration in the agent's scope is the one the model reads.
    const timer = setImmediate(() => {
      if (disposed) return
      agent.ctx.inject(['systemPrompt'], (scope) => empty(scope.systemPrompt, AGENT_SCOPE_SECTIONS))
    })
    let disposed = false
    ctx.on?.('agent/disposed', ({ agent: gone }) => {
      if (gone !== agent) return
      disposed = true
      clearImmediate(timer)
    })
  })
}
