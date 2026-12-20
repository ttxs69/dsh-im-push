import { homedir } from 'node:os'

/** What every hit becomes. */
export const HIDDEN = '<已隐去>'

/** Key names whose value is a secret, whatever the separator (`=`, `:`, or just spaces). */
const KEY = 'secret|token|password|passwd|pwd|auth|bearer|cookie|private[_-]?key|signature|api[_-]?key'

/** Rules in order. The list is the whole policy: nothing here, nothing scrubbed. Long digit runs are not a rule: issue numbers, counts and timestamps stay readable for the model. */
const RULES: [string, RegExp][] = [
  // A key body runs to its END line, or to the end of the text when the END line is missing or cut off.
  ['pem', /-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/g],
  ['token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:live|test|proj|ant)-[A-Za-z0-9_-]{6,}|sk-[A-Za-z0-9_-]{16,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g],
  // Scheme and credentials go together, so the host stays readable: https://u:p@github.com/o/r → github.com/o/r. The user may be empty (redis://:pw@).
  ['url-credentials', /[a-z][a-z0-9+.-]*:\/\/[^/\s@]*:[^/\s@]+@/g],
  // HTTP headers anywhere in a line (curl -v output): the whole value goes.
  ['header', /\b(?:proxy-)?(?:authorization|cookie|set-cookie)["']?\s*[:=]\s*[^\n]*/gi],
  // `API_KEY=abc`, `"token": "abc"`, `{'password': 'x'}`, `password: hunter2`: an identifier made of a key name, an optional closing
  // quote (JSON and Python keys), a separator, one value (a word or a quoted string).
  ['assignment', new RegExp('(\\b[A-Za-z0-9_-]*(?:' + KEY + ')["\']?\\s*[=:]\\s*)("[^"\\n]*"|\'[^\'\\n]*\'|[^\\s\\n]+)', 'gi')],
  // `password hunter2`, `set password to hunter2`: a key, optional `to`/`is`, then a value word. The value must carry a digit or a
  // base64 character: `token is expired`, `secret not found`, `password authentication failed` are sentences, not credentials.
  ['bare-assignment', new RegExp('(\\b(?:' + KEY + ')\\s+(?:(?:to|is)\\s+)?)(?![=:])(?=\\S*[\\d+/=_-])(?:"[^"\\n]*"|\'[^\'\\n]*\'|[^\\s\\n]+)', 'gi')],
  ['long-string', /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{32,}={0,2}(?![A-Za-z0-9+/_-])/g],
  ['check-output', /<\/check-output/gi],
]

export interface Scrubbed {
  text: string
  /** Rule names that hit, in order of first hit, without any of the original text. */
  hits: string[]
}

const replaceWith = (name: string) => (m: string, ...groups: string[]) => {
  switch (name) {
    case 'url-credentials':
      return ''
    case 'assignment':
      { const v = groups[1]!; const q = v.length >= 2 && (v.startsWith('"') && v.endsWith('"') || v.startsWith("'") && v.endsWith("'")) ? v[0] : ''
        return groups[0]! + q + HIDDEN + q }
    case 'bare-assignment':
      return groups[0]! + HIDDEN
    case 'check-output':
      return '<／' + m.slice(2)
    default:
      return HIDDEN
  }
}

/** One scrub for every untrusted text on its way to a model or the owner: script output, script errors, follow_report text. */
export function scrubReport(text: string, home: string = homedir()): Scrubbed {
  let out = text
  const hits: string[] = []
  for (const [name, re] of RULES) {
    re.lastIndex = 0
    if (!re.test(out)) continue
    re.lastIndex = 0
    hits.push(name)
    out = out.replace(re, replaceWith(name))
  }
  // A literal split, not a pattern: the home path may hold regex metacharacters.
  if (home !== '' && out.includes(home)) {
    hits.push('home')
    out = out.split(home).join('~')
  }
  return { text: out, hits }
}

export const scrub = (text: string, home?: string): string => scrubReport(text, home).text
