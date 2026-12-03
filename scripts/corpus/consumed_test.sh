#!/bin/sh
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT HUP INT TERM
mkdir "$D/consumed"
printf '%s\n' abc123 >"$D/gosx-commit"
printf '%s\n' m31labs.dev/gosx/signal m31labs.dev/gosx m31labs.dev/gosx/signal >"$D/consumed/z.txt"
printf '%s\n' m31labs.dev/gosx/signal example.com/unrelated >"$D/consumed/a.txt"
sh "$HERE/consumed.sh" "$D" "$D/got.tsv"
printf 'package\tconsumers\tgosx_commit\nm31labs.dev/gosx\tz\tabc123\nm31labs.dev/gosx/signal\ta,z\tabc123\n' >"$D/want.tsv"
diff -u "$D/want.tsv" "$D/got.tsv"
rm "$D"/consumed/*.txt
if sh "$HERE/consumed.sh" "$D" "$D/got.tsv" 2>/dev/null; then
  echo 'FAIL: missing dependency lists accepted' >&2
  exit 1
fi
diff -u "$D/want.tsv" "$D/got.tsv"
echo 'ok: consumed snapshot merges, sorts, deduplicates, and rejects missing input'
