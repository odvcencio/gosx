#!/bin/sh
# Exercise runner plumbing without fetching consumers or compiling games.
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REAL_GIT=$(command -v git)
export REAL_GIT
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT HUP INT TERM
mkdir -p "$D/bin" "$D/gosx/internal/version"
printf 'const Current = "v0.61.0"\n' >"$D/gosx/internal/version/version.go"
printf 'module m31labs.dev/gosx\n' >"$D/gosx/go.mod"
mkdir -p "$D/gosx/island/aot"
printf 'package aot\n' >"$D/gosx/island/aot/profile.go"
printf 'fixture artifact\n' >"$D/gosx/profile.secret"
printf 'profile.secret\n' >"$D/gosx/.gitignore"
"$REAL_GIT" -C "$D/gosx" init -q
"$REAL_GIT" -C "$D/gosx" add .
printf 'fixture\tunused\tmain\t.\t./...\t./...\t./...\t1m\t./client\tno\n' >"$D/manifest.tsv"
cat >"$D/bin/git" <<'GIT'
#!/bin/sh
if [ "$1" = -C ]; then cd "$2"; shift 2; fi
case "$1" in
  rev-parse) if [ "$2" = --show-toplevel ]; then pwd -P; else echo abc123; fi;;
  init|add|ls-files) "$REAL_GIT" "$@";;
  checkout)
    printf 'profile.*\n' >.gitignore
    case "$PWD" in
      */library) mkdir -p adapter/gosx; moddir=adapter/gosx;;
      *) moddir=.;;
    esac
    printf 'module example.com/fixture\n' >"$moddir/go.mod"
    : >"$moddir/go.sum";;
esac
GIT
cat >"$D/bin/go" <<'GO'
#!/bin/sh
case "$1 $2" in
  'mod edit')
    case " $* " in
      *' -json '*) echo '{"Require":[{"Path":"m31labs.dev/gosx","Version":"v0.61.0"}],"Replace":[{"Old":{"Path":"m31labs.dev/gosx"},"New":{"Path":"./gosx"}}]}' ;;
    esac;;
  'list -mod=mod')
    case " $* " in
      *' -m '*) echo 'm31labs.dev/gosx => ./gosx';;
      *) echo m31labs.dev/gosx; echo m31labs.dev/gosx/signal
         [ "${FAIL_RESOLVE:-0}" != 1 ] || exit 1
         [ "${GOOS:-}" != js ] || echo m31labs.dev/gosx/client/browser;;
    esac;;
  'version ') echo 'go version go1.26.10 linux/amd64';;
esac
exit 0
GO
cat >"$D/bin/remote-run" <<'REMOTE'
#!/bin/sh
shift 2
cd "$1"
shift
# Unprefixed runner diagnostics must never become consumed records.
echo m31labs.dev/gosx/not-a-dependency
# The consumer ignores profile.*, but transport must see tracked GoSX source.
"$REAL_GIT" ls-files --error-unmatch _corpus-gosx/island/aot/profile.go >/dev/null || exit 1
[ -z "$("$REAL_GIT" ls-files -- _corpus-gosx/profile.secret)" ] || exit 1
exec "$@"
REMOTE
chmod +x "$D/bin/"*
export PATH="$D/bin:$PATH" CORPUS_LOCK="$D/lock"
for mode in local remote; do
  if [ "$mode" = remote ]; then set -- -R fixture; else set --; fi
  bash "$HERE/run.sh" -g "$D/gosx" -m "$D/manifest.tsv" -o "$D/$mode" "$@" >"$D/$mode.log" 2>&1
  printf '%s\n' m31labs.dev/gosx m31labs.dev/gosx/client/browser m31labs.dev/gosx/signal >"$D/want.txt"
  diff -u "$D/want.txt" "$D/$mode/abc123/consumed/fixture.txt"
  if FAIL_RESOLVE=1 bash "$HERE/run.sh" -g "$D/gosx" -m "$D/manifest.tsv" -o "$D/$mode" -a -c fixture "$@" >"$D/fail.log" 2>&1; then
    echo "FAIL: $mode resolve pipeline failure accepted" >&2; exit 1
  fi
  [ ! -f "$D/$mode/abc123/consumed/fixture.txt" ]
done
printf 'library\tunused\tmain\tadapter/gosx\t./...\t-\t-\t8m\t-\tno\tlibraries\n' >>"$D/manifest.tsv"
for selection in default games libraries all; do
  if [ "$selection" = default ]; then set --; else set -- -s "$selection"; fi
  bash "$HERE/run.sh" -g "$D/gosx" -m "$D/manifest.tsv" -o "$D/$selection" "$@" >"$D/$selection.log" 2>&1
  matrix="$D/$selection/abc123/matrix.tsv"
  case "$selection" in
    default|games) grep '^fixture' "$matrix" >/dev/null; ! grep '^library' "$matrix" >/dev/null;;
    libraries) grep '^library' "$matrix" >/dev/null; ! grep '^fixture' "$matrix" >/dev/null;;
    all) grep '^fixture' "$matrix" >/dev/null; grep '^library' "$matrix" >/dev/null;;
  esac
  if [ "$selection" = libraries ] || [ "$selection" = all ]; then
    awk -F '\t' '$1=="library" && ($2=="vet" || $2=="test" || $2=="wasm") { if ($3!="N/A") exit 1; n++ } END { if (n!=3) exit 1 }' "$matrix"
  fi
done
if bash "$HERE/run.sh" -s unknown >"$D/invalid.log" 2>&1; then
  echo 'FAIL: invalid selection accepted' >&2; exit 1
fi
# Release mode (-T): complete evidence passes, an exhausted budget and partial runs do not.
bash "$HERE/run.sh" -g "$D/gosx" -m "$D/manifest.tsv" -o "$D/rel" -T v0.63.0 >"$D/rel.log" 2>&1 ||
  { echo 'FAIL: complete release run rejected' >&2; cat "$D/rel.log" >&2; exit 1; }
jq -e '.mode == "release" and .release_tag == "v0.63.0" and .complete == true and .gosx.commit == "abc123" and .runner_version == "2"' "$D/rel/abc123/receipt.json" >/dev/null
if bash "$HERE/run.sh" -g "$D/gosx" -m "$D/manifest.tsv" -o "$D/relbudget" -T v0.63.0 -B 0 >"$D/relbudget.log" 2>&1; then
  echo 'FAIL: release run with an exhausted budget accepted' >&2; exit 1
fi
grep -q 'fixture resolve (missing): SKIP: time budget 0s spent' "$D/relbudget.log"
if bash "$HERE/run.sh" -g "$D/gosx" -m "$D/manifest.tsv" -o "$D/relbudget" -B 0 >"$D/everyday-budget.log" 2>&1; then :; else
  echo 'FAIL: everyday run with an exhausted budget changed its exit status' >&2; exit 1
fi
jq -e '.mode == "check" and .complete == false' "$D/relbudget/abc123/receipt.json" >/dev/null
if bash "$HERE/run.sh" -g "$D/gosx" -m "$D/manifest.tsv" -o "$D/relpartial" -T v0.63.0 -c fixture >"$D/relpartial.log" 2>&1; then
  echo 'FAIL: partial release run accepted' >&2; exit 1
fi
if bash "$HERE/run.sh" -g "$D/gosx" -m "$D/manifest.tsv" -o "$D/relbad" -T 0.63 >"$D/relbad.log" 2>&1; then
  echo 'FAIL: malformed release tag accepted' >&2; exit 1
fi
echo 'ok: dependency capture, failed/stale lists, and games/libraries/all selection'
