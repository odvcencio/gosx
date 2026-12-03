#!/bin/sh
# Merge a successful corpus run's dependency lists into the release snapshot.
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: consumed.sh OUT [DEST]" >&2
  exit 2
fi
OUT=$1
DEST=${2:-"$HERE/consumed.tsv"}
COMMIT=$(cat "$OUT/gosx-commit")
case "${COMMIT%-dirty}" in ''|*[!a-f0-9-]* ) echo "invalid GoSX commit: $COMMIT" >&2; exit 1;; esac
set -- "$OUT"/consumed/*.txt
[ -f "$1" ] || { echo "no consumed package lists in $OUT/consumed" >&2; exit 1; }
TMP=$(mktemp "${DEST}.XXXXXX")
trap 'rm -f "$TMP"' EXIT HUP INT TERM
printf 'package\tconsumers\tgosx_commit\n' >"$TMP"
# Sort the input paths and package/consumer pairs so repeated records and input
# ordering cannot change the snapshot.
awk '
  FNR == 1 { name = FILENAME; sub(/^.*\//, "", name); sub(/\.txt$/, "", name) }
  /^m31labs[.]dev\/gosx(\/|$)/ { print $0 "\t" name }
' "$@" | LC_ALL=C sort -u | awk -F '\t' -v commit="$COMMIT" '
  function emit() { if (pkg != "") print pkg "\t" consumers "\t" commit }
  $1 != pkg { emit(); pkg = $1; consumers = $2; next }
  { consumers = consumers "," $2 }
  END { emit() }
' >>"$TMP"
mv "$TMP" "$DEST"
