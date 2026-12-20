/**
/**
 * Preset-scoped prompt trimmer for task sessions (DESIGN-v3 1.2).
 *
 * Mounted as a child plugin of an agent preset. Two layers, because the host registers the same
 * sections at different scopes:
 *
 * 1. Preset scope: same-named empty sections withdraw the root registrations that sit above the
 *    preset (dsh-system-prompt: nearest scope wins, empty text withdraws).
 * 2. The `system-prompt/assemble` waterfall, scope-filtered to agents bound to this preset: drops
 *    every listed section from the assembled presentation, whatever scope it came from. This is what
 *    removes `computer-use:dsh-cua` and `context:file-reference`, which dsh-cua and
 *    dsh-file-reference-local register on `agent.ctx` (nearer than the preset) on agent/created;
 *    their listener order relative to this plugin is not something to depend on.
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
  /** Scope-filtered `system-prompt/assemble` waterfall; absent in a host that gives the preset no scope events. */
  on?(event: 'system-prompt/assemble', listener: (assembly: Presentation, context: unknown, next: () => Promise<Presentation>) => Promise<Presentation>): () => void
}

export interface AssembledSectionLike {
  name: string
  text: string
}

export interface Presentation {
  sections: AssembledSectionLike[]
  contexts: unknown[]
  variables: Record<string, unknown>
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

const WITHDRAWN_NAMES: ReadonlySet<string> = new Set(WITHDRAWN_SECTIONS.map(s => s.name))

/** Sections removed from an assembled presentation, wherever they were registered. */
export function trimPresentation(assembly: Presentation): Presentation {
  if (!assembly.sections.some(s => WITHDRAWN_NAMES.has(s.name))) return assembly
  return { ...assembly, sections: assembly.sections.filter(s => !WITHDRAWN_NAMES.has(s.name)) }
}

/** The host calls this with the preset scope. Every registration goes through ctx.effect. */
export function apply(ctx: ContextLike): void {
  for (const { name: section, order } of WITHDRAWN_SECTIONS) {
    ctx.effect(() => ctx.systemPrompt.section({ name: section, order: ctx.systemPrompt.getSectionOrder(order), text: '' }))
  }
  ctx.effect(() => ctx.systemPrompt.suppressRuntimeContext())
  const on = ctx.on?.bind(ctx)
  if (on) ctx.effect(() => on('system-prompt/assemble', async (_assembly, _context, next) => trimPresentation(await next())))
}
