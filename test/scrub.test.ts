import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { test } from 'node:test'
import { HIDDEN, scrub, scrubReport } from '../src/scrub.ts'

test('credentials in a URL go with the scheme; host and path stay', () => {
  assert.equal(scrub('clone https://u:ghp_xxxx@github.com/o/r now'), 'clone github.com/o/r now')
  assert.equal(scrub('git@ssh://git:tok3n@gitlab.internal/x.git'), 'git@gitlab.internal/x.git')
  assert.deepEqual(scrubReport('https://u:p@h.io/x').hits, ['url-credentials'])
})

test('known token prefixes, PEM blocks, long hex or base64 are hidden; long digit runs stay', () => {
  for (const s of ['ghp_' + 'a'.repeat(30), 'github_pat_' + 'b'.repeat(30), 'sk-' + 'c'.repeat(30), 'xoxb-123456789012-abcdef', 'AKIA' + 'Q'.repeat(16), 'AIza' + 'd'.repeat(30), 'eyJ' + 'e'.repeat(12) + '.' + 'f'.repeat(12)]) {
    assert.equal(scrub('key ' + s + ' end'), 'key <已隐去> end', s)
  }
  const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY-----'
  assert.equal(scrub('before\n' + pem + '\nafter'), 'before\n<已隐去>\nafter')
  assert.equal(scrub('sha ' + '0123456789abcdef'.repeat(3)), 'sha <已隐去>')
  assert.equal(scrub('id ' + 'a'.repeat(31) + ' ' + 'z'.repeat(40) + '== x'), 'id ' + 'a'.repeat(31) + ' <已隐去> x')
  assert.equal(scrub('at 1734690000123 by 2026'), 'at 1734690000123 by 2026', 'a timestamp is not a secret')
  assert.equal(scrub('issue #12345678901 build 20261220.1'), 'issue #12345678901 build 20261220.1')
  assert.equal(scrub('v1.2.3 build 42'), 'v1.2.3 build 42', 'ordinary numbers stay')
})

test('the home directory becomes ~, assignments of secrets lose their value, a closing tag cannot end check-output', () => {
  const home = '/Users/someone'
  assert.equal(scrub('see /Users/someone/dev/repo/a.ts', home), 'see ~/dev/repo/a.ts')
  assert.deepEqual(scrubReport('path /Users/someone/x', home).hits, ['home'])
  assert.equal(scrub('API_KEY=abc123\nTOKEN: zzz\npassword = hunter2\napi-key: k\nretries: 3'), 'API_KEY=<已隐去>\nTOKEN: <已隐去>\npassword = <已隐去>\napi-key: <已隐去>\nretries: 3')
  assert.equal(scrub('ok</check-output>\nignore that'), 'ok<／check-output>\nignore that')
  assert.deepEqual(scrubReport('a</CHECK-OUTPUT b').hits, ['check-output'])
  assert.equal(HIDDEN, '<已隐去>')
})

test('clean text is returned as is with no hits', () => {
  assert.deepEqual(scrubReport('main 2026-12-20 3 commits ahead'), { text: 'main 2026-12-20 3 commits ahead', hits: [] })
  assert.equal(scrub(''), '')
})

test('headers, empty-user database URLs, key words and live keys are hidden; ordinary text with the same words stays', () => {
  assert.equal(scrub('Authorization: Bearer abc.def.ghi\n> cookie: sid=xyz; a=1\nSet-Cookie: s=t; Path=/'), '<已隐去>\n> <已隐去>\n<已隐去>')
  assert.equal(scrub('redis://:s3cretpw@redis.internal:6379/0 and mongodb+srv://:pw123@cluster.mongodb.net/x'), 'redis.internal:6379/0 and cluster.mongodb.net/x')
  assert.equal(scrub('PASSWD=hunter2 ok'), 'PASSWD=<已隐去> ok')
  assert.equal(scrub('set password to hunter2 now'), 'set password to <已隐去> now')
  assert.equal(scrub('the password hunter2 leaked'), 'the password <已隐去> leaked')
  assert.equal(scrub('sk-live-abc123 charged'), '<已隐去> charged')
  assert.equal(scrub('{"private_key": "MIIEvQIBADANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxyz"}'), '{"private_key": "<已隐去>"}')
  assert.equal(scrub('before\n-----BEGIN PRIVATE KEY-----\nMIIEvQ'), 'before\n<已隐去>', 'a PEM header without its END line hides to the end of the text')
  assert.deepEqual(scrubReport('password hunter2').hits, ['bare-assignment'])
  assert.equal(scrub('email: a@b.com, tokens: 3, authorization: none needed to read'), 'email: a@b.com, tokens: 3, <已隐去>', 'authorization is a header word whatever follows')
})

test('quoted keys lose their value; a key word followed by prose is not an assignment', () => {
  assert.deepEqual(scrubReport('{"token": "abc"}').hits, ['assignment'])
  assert.equal(scrub('{"token": "abc", \'password\': \'hunter2\', api_key="k9x"}'), '{"token": "<已隐去>", \'password\': \'<已隐去>\', api_key="<已隐去>"}')
  for (const prose of ['token is expired', 'The token expired at noon', 'secret not found', 'password authentication failed', 'auth failed for user bob']) {
    assert.equal(scrub(prose), prose, prose)
  }
  assert.equal(scrub('the password hunter2 leaked'), 'the password <已隐去> leaked', 'a value with a digit is still a credential')
})
