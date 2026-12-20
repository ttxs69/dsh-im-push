import { homedir } from 'node:os'

/** What every hit becomes. */
export const HIDDEN = '<已隐去>'

/**
 * Ordered (rule name, pattern). The list is the whole policy: nothing here, nothing scrubbed.
 */
const RULES: [string, RegExp][] = [
  ['pem', /-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g],
  ['token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g],
  // Scheme and credentials go together, so the host stays readable: https://u:p@github.com/o/r → github.com/o/r.
  ['url-credentials', /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/g],
  ['assignment', /([^\n]*?(?:secret|token|password|api[_-]?key)[^\n]*?[=:]\s*)[^\n]+/gi],
  ['long-string', /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{32,}={0,2}(?![A-Za-z0-9+/_-])/g],
  ['digits', /\b\d{8,}\b/g],
  ['check-output', /<\/check-output/gi],
]

export interface Scrubbed {
  text: string
  /** Rule names that hit, in order of first hit, without any of the original text. */
  hits: string[]
}

/** One scrub for every untrusted text on its way to a model or the owner: script output, script errors, follow_report text. */
export function scrubReport(text: string, home: string = homedir()): Scrubbed {
  let out = text
  const hits: string[] = []
  for (const [name, re] of RULES) {
    if (!re.test(out)) continue
    re.lastIndex = 0
    hits.push(name)
    out = out.replace(re, name === 'url-credentials' ? () => '' : name === 'assignment' ? (_m, key: string) => key + HIDDEN : name === 'check-output' ? (m: string) => '<／' + m.slice(2) : () => HIDDEN)
  }
  // A literal split, not a pattern: the home path may hold regex metacharacters.
  if (home !== '' && out.includes(home)) {
    hits.push('home')
    out = out.split(home).join('~')
  }
  return { text: out, hits }
}

export const scrub = (text: string, home?: string): string => scrubReport(text, home).text