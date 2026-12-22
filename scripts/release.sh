#!/usr/bin/env bash
# Release dsh-im-push into the running profile and prove that the host loaded that build.
#
#   scripts/release.sh                       test, commit lib, bump, pack, install, compare
#   RELEASE_DRY_RUN=1 scripts/release.sh     the same checks, then print the plan; stops before the first commit
#   RELEASE_LEVEL=minor scripts/release.sh    bump minor (default patch); major also accepted
#   scripts/release.sh --verify              wait for the `loaded` line of the installed build and check what follows
#
# DSH_HOME (default ~/.dsh) and DSH_PROFILE (default web) name the profile that gets the build.
# Tarballs are packed into ~/.cache/dsh-im-push/ and kept: the profile's package.json and lockfile pin that path.
# RELEASE_MARKER (default /tmp/dsh-im-push-release.json) remembers {version, installedAt, loadedAt}; a rerun
# rebuilds it when it is lost. RELEASE_LEVEL (patch | minor | major) is the semver step of the bump.
# Rerun at any point. Git decides the step: while refs/tags/v<version> is at HEAD this build was bumped
# already and is only installed again when the profile does not carry its files. Once the profile carries this
# version and its `loaded` line was seen, the script prints `already released <version>` and exits 0.
set -euo pipefail

DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE="${DSH_PROFILE:-web}"
CACHE="$HOME/.cache/dsh-im-push"
MARKER="${RELEASE_MARKER:-/tmp/dsh-im-push-release.json}"
INSTALLED="$DSH_HOME/profiles/$PROFILE/node_modules/dsh-im-push"
LOG="$DSH_HOME/logs/im-push.jsonl"
RELOAD="reload the plugin (plugin_manager set_plugin include:im-push false, then true), then run scripts/release.sh --verify"

cd "$(dirname "$0")/.."
say() { echo "release: $*"; }
die() { echo "release: $*" >&2; exit 1; }
pkg() { node -p "require('./package.json').$1"; }
dry_run() { [ "${RELEASE_DRY_RUN:-0}" = 1 ]; }
# refs/tags/v<version> at HEAD: this build was bumped already, whatever a stopped run left behind.
tagged_head() { [ "$(git rev-parse -q --verify "refs/tags/v$1^{commit}" 2>/dev/null || true)" = "$(git rev-parse HEAD)" ]; }
marker_value() {
  [ -f "$MARKER" ] || return 0
  node -e 'let m = {}; try { m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch {} const v = m[process.argv[2]]; if (v !== undefined) process.stdout.write(String(v));' "$MARKER" "$1"
}

# marker_write <version> <installedAt> starts a marker, marker_loaded <loadedAt> records the `loaded` line that was
# accepted. RELEASE_DRY_RUN=1 writes neither.
marker_write() {
  if dry_run; then say "dry run: would write $MARKER (version $1, installedAt $2)"; return; fi
  node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ version: process.argv[2], installedAt: Number(process.argv[3]) }, null, 2) + "\n")' "$MARKER" "$1" "$2"
}
marker_loaded() {
  if dry_run; then say "dry run: would add loadedAt $1 to $MARKER"; return; fi
  MARKER="$MARKER" node -e 'const fs = require("fs"); const m = JSON.parse(fs.readFileSync(process.env.MARKER, "utf8")); m.loadedAt = Number(process.argv[1]); fs.writeFileSync(process.env.MARKER, JSON.stringify(m, null, 2) + "\n");' "$1"
}

# Every file the package ships (what `npm pack --dry-run` lists) must have a byte-equal twin in the profile
# (sha256); prints one line per difference.
shipped_compare() {
  INSTALLED="$INSTALLED" node <<'EOF'
const fs = require('fs'), path = require('path'), crypto = require('crypto'), { execFileSync } = require('child_process');
const installed = process.env.INSTALLED;
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
// The walk skips node_modules: pnpm nests a dependency there, the package does not ship it.
const walk = (dir) => fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(path.join(dir, e.name))) : [path.join(dir, e.name)]) : [];
let shipped;
try {
  shipped = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))[0].files.map((f) => f.path);
} catch (e) {
  console.log(`  npm pack --dry-run failed: ${String(e.stderr || e.message).trim()}`); process.exit(1);
}
let bad = 0;
for (const f of shipped) {
  const other = path.join(installed, f);
  if (!fs.existsSync(other)) { console.log(`  missing in the profile: ${f}`); bad++; }
  else if (sha(f) !== sha(other)) { console.log(`  differs: ${f}`); bad++; }
}
for (const f of walk(installed).map((f) => path.relative(installed, f)).sort()) {
  if (!shipped.includes(f)) { console.log(`  only in the profile: ${f}`); bad++; }
}
console.log(bad ? `installed package differs from the repo in ${bad} file(s)` : `installed package matches the repo (${shipped.length} files)`);
process.exit(bad ? 1 : 0);
EOF
}

# One look at the plugin log: line 1 = verdict (waiting | ok | fail) + TAB + the ts of the `loaded` line (empty
# until one has ts >= <since>); then the lines to show.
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
  if (at < 0) { console.log('waiting\t'); return; }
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

# Sets verdict, loaded_ts (empty until a `loaded` line with ts >= <since>) and shown (the lines to print).
look() {
  local out
  out="$(verify_once "$1")"
  verdict="${out%%$'\t'*}"
  loaded_ts="${out#*$'\t'}"
  loaded_ts="${loaded_ts%%$'\n'*}"
  case "$out" in *$'\n'*) shown="${out#*$'\n'}" ;; *) shown="" ;; esac
}

# <version> <loaded_ts>: the installed build came up; shown comes from the last look.
confirm_live() {
  echo "$shown"
  marker_loaded "$2"
  say "installed version $1 is live (loaded $2, marker $MARKER)"
}

verify() {
  local version installedAt deadline
  [ -f "$MARKER" ] || die "no $MARKER: run scripts/release.sh first"
  version="$(marker_value version)"; installedAt="$(marker_value installedAt)"
  [ -n "$version" ] && [ -n "$installedAt" ] || die "$MARKER has no version/installedAt"
  deadline=$(( $(date +%s) + 240 ))
  while :; do
    look "$installedAt"
    [ "$verdict" = waiting ] && [ "$(date +%s)" -lt "$deadline" ] || break
    sleep 2
  done
  case "$verdict" in
    ok) confirm_live "$version" "$loaded_ts" ;;
    fail) echo "$shown"; die "installed version $version did not come up cleanly" ;;
    *) if [ -n "$loaded_ts" ]; then die "a 'loaded' line at $loaded_ts but no task-preset line within 240 s in $LOG (installed version $version)"; fi
       die "no 'loaded' line with ts >= $installedAt in $LOG within 240 s (installed version $version)" ;;
  esac
}

# The profile carries the version tagged at HEAD, so the bump and the install are done. The marker and one look
# at the log say whether the host loaded it. Exits.
report_state() {
  local version installedAt
  version="$(pkg version)"
  if [ "$(marker_value version)" = "$version" ] && [ -n "$(marker_value loadedAt)" ]; then
    say "already released $version"
    exit 0
  fi
  installedAt="$(marker_value installedAt)"
  if [ "$(marker_value version)" != "$version" ] || [ -z "$installedAt" ]; then
    # A run stopped before the marker was written, or the marker was lost: pnpm wrote the installed package.json
    # at the install, so no `loaded` line of this build is older than that.
    installedAt="$(node -p 'Math.floor(require("fs").statSync(process.argv[1]).mtimeMs)' "$INSTALLED/package.json")"
    marker_write "$version" "$installedAt"
    dry_run || say "rebuilt $MARKER for $version"
  fi
  # One look, no wait: a failed --verify, or a reload that was never verified, must not ask for a second reload.
  look "$installedAt"
  case "$verdict" in
    ok) confirm_live "$version" "$loaded_ts"; say "already released $version"; exit 0 ;;
    fail) echo "$shown"; die "installed version $version did not come up cleanly" ;;
    *) if [ -n "$loaded_ts" ]; then say "installed $version, 'loaded' at $loaded_ts but no task-preset line in $LOG yet: run scripts/release.sh --verify"
       else say "installed $version but not loaded yet: $RELOAD"; fi
       exit 0 ;;
  esac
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
  if dry_run; then
    git status --porcelain -- lib
    say "dry run: would commit lib/ as 'build: lib'"
  else
    git add lib && git commit -q -m 'build: lib'
    say "committed lib/ (build: lib)"
  fi
fi

version="$(pkg version)"
level="${RELEASE_LEVEL:-patch}"
case "$level" in patch|minor|major) ;; *) die "RELEASE_LEVEL must be patch, minor or major, got '$level'" ;; esac

# 4. Git decides the step. While refs/tags/v<version> is at HEAD this build was bumped already: it is installed
#    again only when the profile does not carry its files, and never bumped twice.
bump=yes
if tagged_head "$version"; then
  if shipped_compare; then report_state; fi
  bump=no
  next="$version"
  say "v$version is tagged at HEAD and the profile does not carry it: installing this build again, no bump"
else
  next="$(RELEASE_LEVEL="$level" node -p "const v = require('./package.json').version.split('.').map(Number); const l = process.env.RELEASE_LEVEL; if (l === 'major') { v[0]++; v[1] = 0; v[2] = 0 } else if (l === 'minor') { v[1]++; v[2] = 0 } else v[2]++; v.join('.')")"
  case "$next" in *[!0-9.]*) die "cannot derive the next version from $version; set an x.y.z version first" ;; esac
  # npm version commits before it tags, so a tag that exists already would stay on an older commit and leave
  # the new commit untagged.
  [ -z "$(git rev-parse -q --verify "refs/tags/v$next" 2>/dev/null || true)" ] || die "tag v$next already exists; delete or rename it before releasing $version -> $next"
fi
name="$(pkg name)-$next.tgz"
tarball="$CACHE/$name"

if dry_run; then
  say "dry run: npm test passed, nothing committed, bumped, packed or installed"
  if [ "$bump" = yes ]; then say "dry run: would bump $version -> $next (npm version $level: commit 'chore(release): $next', tag v$next)"
  else say "dry run: no bump, v$next is tagged at HEAD"; fi
  say "dry run: would pack $tarball and check package/package.json == $next"
  say "dry run: would run: dsh plugin --profile $PROFILE add $tarball"
  say "dry run: would re-compare the shipped files, write $MARKER, then print: $RELOAD"
  exit 0
fi

# 5. Version commit and tag.
if [ "$bump" = yes ]; then
  new="$(npm version "$level" -m 'chore(release): %s' | tail -n 1)"
  new="${new#v}"
  [ "$new" = "$next" ] || die "npm version made $new, expected $next"
  say "bumped $version -> $next (commit + tag v$new)"
fi

# 6. Tarball, with the version inside. The profile pins this path, so it must outlive /tmp.
mkdir -p "$CACHE"
rm -f "$tarball"
packed_as="$(npm pack --pack-destination "$CACHE" | tail -n 1)"
[ "$packed_as" = "$name" ] || die "npm pack wrote \"$packed_as\", expected $tarball"
packed="$(tar -xOf "$tarball" package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')"
[ "$packed" = "$next" ] || die "$tarball carries version $packed, not $next"
say "packed $tarball (package.json $packed)"

# 7. Into the profile. pnpm extracts nothing when the profile pinned this tarball already.
pinned_before="$(node -p "require(process.argv[1]).dependencies['$(pkg name)'] || ''" "$DSH_HOME/profiles/$PROFILE/package.json" 2>/dev/null || true)"
if ! dsh plugin --profile "$PROFILE" add "$tarball"; then die "dsh plugin add failed; $tarball is kept"; fi

# 8. The profile must now carry exactly the repo build.
if ! shipped_compare; then
  if [ "$pinned_before" = "file:$tarball" ]; then
    die "the profile pinned $tarball before this run, so pnpm extracted nothing and its copy differs: remove it (dsh plugin --profile $PROFILE remove $(pkg name)) and rerun"
  fi
  die "the profile does not carry the repo build after the install"
fi
marker_write "$next" "$(node -p 'Date.now()')" || die "installed $next into $DSH_HOME/profiles/$PROFILE but could not write $MARKER: a rerun rebuilds it"
say "installed $next into $DSH_HOME/profiles/$PROFILE and wrote $MARKER"
say "one manual step left: $RELOAD"
