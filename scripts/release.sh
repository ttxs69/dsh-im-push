#!/usr/bin/env bash
# Release dsh-im-push into the running profile and prove that the host loaded that build.
#
#   scripts/release.sh                       test, commit lib, bump, pack, install, compare
#   RELEASE_DRY_RUN=1 scripts/release.sh     the same checks, then print the plan; stops before the first commit
#   RELEASE_LEVEL=minor scripts/release.sh    bump minor (default patch); major also accepted
#   scripts/release.sh --verify              wait for the `loaded` line of the installed build and check what follows
#
# DSH_HOME (default ~/.dsh) and DSH_PROFILE (default web) name the profile that gets the build.
# RELEASE_MARKER (default /tmp/dsh-im-push-release.json) remembers {version, installedAt, loadedAt}.
# RELEASE_LEVEL (patch | minor | major) is the semver step of the bump.
# Rerun at any point: once the profile carries this version and a `loaded` line newer than its files,
# the script prints `already released <version>` and exits 0.
set -euo pipefail

DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE="${DSH_PROFILE:-web}"
MARKER="${RELEASE_MARKER:-/tmp/dsh-im-push-release.json}"
INSTALLED="$DSH_HOME/profiles/$PROFILE/node_modules/dsh-im-push/lib"
LOG="$DSH_HOME/logs/im-push.jsonl"
RELOAD="reload the plugin (plugin_manager set_plugin include:im-push false, then true), then run scripts/release.sh --verify"

cd "$(dirname "$0")/.."
say() { echo "release: $*"; }
die() { echo "release: $*" >&2; exit 1; }
pkg() { node -p "require('./package.json').$1"; }
marker_value() {
  [ -f "$MARKER" ] || return 0
  node -e 'let m = {}; try { m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch {} const v = m[process.argv[2]]; if (v !== undefined) process.stdout.write(String(v));' "$MARKER" "$1"
}

# Every repo lib/*.js must have a byte-equal twin in the profile (sha256); prints one line per difference.
lib_compare() {
  INSTALLED="$INSTALLED" node <<'EOF'
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const installed = process.env.INSTALLED;
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const js = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort() : []);
const repo = js('lib');
let bad = 0;
for (const f of repo) {
  const other = path.join(installed, f);
  if (!fs.existsSync(other)) { console.log(`  missing in the profile: lib/${f}`); bad++; }
  else if (sha(path.join('lib', f)) !== sha(other)) { console.log(`  differs: lib/${f}`); bad++; }
}
for (const f of js(installed)) if (!repo.includes(f)) { console.log(`  only in the profile: lib/${f}`); bad++; }
console.log(bad ? `installed lib differs from the repo in ${bad} file(s)` : `installed lib matches the repo (${repo.length} files)`);
process.exit(bad ? 1 : 0);
EOF
}

# released  = the profile carries this version and a `loaded` line newer than the installed files
# installed = installed from this version, no `loaded` line yet   → the reload step is still open
release_state() {
  MARKER="$MARKER" INSTALLED="$INSTALLED" node <<'EOF'
(() => {
const fs = require('fs'), path = require('path');
let m = {};
try { m = JSON.parse(fs.readFileSync(process.env.MARKER, 'utf8')); } catch {}
if (m.version !== require('./package.json').version || !m.installedAt) { console.log('none'); return; }
const dir = process.env.INSTALLED;
const newest = Math.max(0, ...fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => fs.statSync(path.join(dir, f)).mtimeMs));
console.log(m.loadedAt && m.loadedAt > newest ? 'released' : 'installed');
})();
EOF
}

# One look at the plugin log: line 1 = verdict (waiting | ok | fail) + TAB + the ts of the `loaded` line; then the lines to show.
# (bash 3.2: the ts goes behind a TAB because `${rest%%$'\n'}` does not strip at a newline there.)
verify_once() {
  LOG="$LOG" INSTALLED_AT="$1" node <<'EOF'
(() => {
const fs = require('fs');
const since = Number(process.env.INSTALLED_AT);
let rows = [];
try { rows = fs.readFileSync(process.env.LOG, 'utf8').split('\n').filter(Boolean); } catch {}
const parse = (l) => { try { return JSON.parse(l); } catch { return {}; } };
const at = rows.findIndex((l) => { const e = parse(l); return e.event === 'loaded' && e.ts >= since; });
  if (at < 0) { console.log('waiting'); return; }
const errors = [];
let preset = null;
for (const l of rows.slice(at + 1)) {
  const e = parse(l);
  if (e.event === 'error') errors.push(l);
  if (e.event === 'task-preset') { preset = { line: l, outcome: e.outcome }; break; }
}
const verdict = errors.length ? 'fail' : preset ? (preset.outcome === 'ok' ? 'ok' : 'fail') : 'waiting';
  console.log([verdict + '\t' + parse(rows[at]).ts, rows[at], ...errors, ...(preset ? [preset.line] : [])].join('\n'));
})();
EOF
}

verify() {
  local version installedAt deadline out verdict head loaded_ts shown
  [ -f "$MARKER" ] || die "no $MARKER: run scripts/release.sh first"
  version="$(marker_value version)"; installedAt="$(marker_value installedAt)"
  [ -n "$version" ] && [ -n "$installedAt" ] || die "$MARKER has no version/installedAt"
  deadline=$(( $(date +%s) + 240 ))
  while :; do
    out="$(verify_once "$installedAt")"
    head="${out%%$'\n'*}"
    verdict="${head%%$'\t'*}"
    [ "$verdict" = waiting ] && [ "$(date +%s)" -lt "$deadline" ] || break
    sleep 2
  done
  loaded_ts="${head#*$'\t'}"
  shown="${out#*$'\n'}"
  if [ "$verdict" = waiting ]; then
    die "no 'loaded' line with ts >= $installedAt in $LOG within 240 s (installed version $version)"
  fi
  echo "$shown"
  if [ "$verdict" != ok ]; then
    die "installed version $version did not come up cleanly"
  fi
  MARKER="$MARKER" node -e 'const fs = require("fs"); const m = JSON.parse(fs.readFileSync(process.env.MARKER, "utf8")); m.loadedAt = Number(process.argv[1]); fs.writeFileSync(process.env.MARKER, JSON.stringify(m, null, 2) + "\n");' "$loaded_ts"
  say "installed version $version is live (loaded $loaded_ts, marker $MARKER)"
}

case "${1:-}" in
  '') ;;
  --verify) verify; exit $? ;;
  *) die "usage: scripts/release.sh [--verify]   (RELEASE_DRY_RUN=1: everything short of the commit, bump and install)" ;;
esac

# 1. Nothing uncommitted outside lib/ (npm version refuses a dirty tree anyway).
dirty="$(git status --porcelain -- . ':(exclude)lib')"
[ -z "$dirty" ] || { echo "$dirty"; die "uncommitted changes outside lib/: commit or remove them first"; }

# 2. The same gate as a commit: tsc, build, unit tests.
npm test

# 3. lib/ is a committed build artifact.
if [ -n "$(git status --porcelain -- lib)" ]; then
  if [ "${RELEASE_DRY_RUN:-0}" = 1 ]; then
    git status --porcelain -- lib
    say "dry run: would commit lib/ as 'build: lib'"
  else
    git add lib && git commit -q -m 'build: lib'
    say "committed lib/ (build: lib)"
  fi
fi

# 4. Is the profile already running this exact build?
hashes=equal
lib_compare || hashes=differ
state=none
if [ "$hashes" = equal ]; then state="$(release_state)"; fi
case "$state" in
  released) say "already released $(pkg version)"; exit 0 ;;
  installed) say "installed $(pkg version) but not loaded yet: $RELOAD"; exit 0 ;;
esac

version="$(pkg version)"
level="${RELEASE_LEVEL:-patch}"
case "$level" in patch|minor|major) ;; *) die "RELEASE_LEVEL must be patch, minor or major, got '$level'" ;; esac
next="$(RELEASE_LEVEL="$level" node -p "const v = require('./package.json').version.split('.').map(Number); const l = process.env.RELEASE_LEVEL; if (l === 'major') { v[0]++; v[1] = 0; v[2] = 0 } else if (l === 'minor') { v[1]++; v[2] = 0 } else v[2]++; v.join('.')")"
tarball="$(pkg name)-$next.tgz"

if [ "${RELEASE_DRY_RUN:-0}" = 1 ]; then
  say "dry run: npm test passed, nothing committed, bumped, packed or installed"
  say "dry run: would bump $version -> $next (npm version $level: commit 'chore(release): $next', tag v$next)"
  say "dry run: would pack /tmp/$tarball and check package/package.json == $next"
  say "dry run: would run: dsh plugin --profile $PROFILE add /tmp/$tarball"
  say "dry run: would re-compare the lib hashes, write $MARKER, then print: $RELOAD"
  exit 0
fi

# 5. Version commit and tag.
new="$(npm version "$level" -m 'chore(release): %s' | tail -n 1)"
new="${new#v}"
[ "$new" = "$next" ] || die "npm version made $new, expected $next"
say "bumped $version -> $next (commit + tag v$new)"

# 6. Tarball, with the new version inside.
rm -f "/tmp/$tarball"
packed_as="$(npm pack --pack-destination /tmp | tail -n 1)"
[ "$packed_as" = "$tarball" ] || die "npm pack wrote \"$packed_as\", expected /tmp/$tarball"
packed="$(tar -xOf "/tmp/$tarball" package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')"
[ "$packed" = "$new" ] || die "/tmp/$tarball carries version $packed, not $new"
say "packed /tmp/$tarball (package.json $packed)"

# 7. Into the profile.
if ! dsh plugin --profile "$PROFILE" add "/tmp/$tarball"; then die "dsh plugin add failed; /tmp/$tarball is kept"; fi

# 8. The profile must now carry exactly the repo build.
lib_compare || die "the profile does not carry the repo build after the install"
node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ version: process.argv[2], installedAt: Date.now() }, null, 2) + "\n")' "$MARKER" "$new"
say "installed $new into $DSH_HOME/profiles/$PROFILE and wrote $MARKER"
say "one manual step left: $RELOAD"
