/**
 * Preset-scoped prompt trimmer for task sessions (DESIGN-v3 1.2).
 *
 * Mounted as a child plugin of an agent preset. A preset revision is the parent
 * scope of every Agent bound to it, so a same-named section registered here is
 * nearer than the root one and wins; empty text withdraws the instruction.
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

/** The host calls this with the preset scope. Every registration goes through ctx.effect. */
export function apply(ctx: ContextLike): void {
  for (const { name: section, order } of WITHDRAWN_SECTIONS) {
    ctx.effect(() => ctx.systemPrompt.section({ name: section, order: ctx.systemPrompt.getSectionOrder(order), text: '' }))
  }
  ctx.effect(() => ctx.systemPrompt.suppressRuntimeContext())
}
