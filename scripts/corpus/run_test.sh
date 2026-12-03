#!/bin/sh
# Exercise runner plumbing without fetching consumers or compiling games.
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT HUP INT TERM
mkdir -p "$D/bin" "$D/gosx/internal/version"
printf 'const Current = "v0.61.0"\n' >"$D/gosx/internal/version/version.go"
printf 'module m31labs.dev/gosx\n' >"$D/gosx/go.mod"
printf 'fixture\tunused\tmain\t.\t./...\t./...\t./...\t1m\t./client\tno\n' >"$D/manifest.tsv"
cat >"$D/bin/git" <<'GIT'
#!/bin/sh
[ "$1" != -C ] || shift 2
case "$1" in
  rev-parse) echo abc123;;
  checkout) printf 'module example.com/fixture\n' >go.mod; : >go.sum;;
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
echo 'ok: local/remote dependency capture includes WASM and drops failed/stale lists'
