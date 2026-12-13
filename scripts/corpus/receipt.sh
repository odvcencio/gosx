#!/usr/bin/env bash
# Write the machine-readable receipt of a corpus run and, in release mode,
# judge it. See scripts/corpus/README.md.
# usage: receipt.sh OUT_DIR KNOWN_TSV
#
# Reads OUT_DIR/{matrix.tsv,consumers.tsv,selected.tsv}; writes OUT_DIR/receipt.json.
# Run metadata comes from RC_* environment variables set by run.sh:
#   RC_MODE (check|release) RC_TAG RC_GOSX_COMMIT RC_GOSX_DIRTY RC_GOSX_REF
#   RC_GOSX_VERSION RC_SELECTION RC_BASELINE RC_PARTIAL RC_BUDGET RC_ACTIVE
#   RC_GO RC_RUNNER_VERSION RC_DATE
# In release mode the exit status is 1 when any required consumer is missing a
# result for any check, a check failed without an unexpired waiver, or a waiver
# expired. In check mode the exit status is 0 (run.sh keeps its own rules).
set -uo pipefail
OUT="${1:?out dir}"; KNOWN="${2:?known.tsv}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE="${RC_MODE:-check}"
CHECKS="resolve build vet test wasm"
cells="$(mktemp)"; waivers="$(mktemp)"; problems="$(mktemp)"
trap 'rm -f "$cells" "$waivers" "$problems"' EXIT

# One output row per required consumer and check, in manifest order.
while IFS=$'\t' read -r name _set _pub _ref; do
  [ -n "$name" ] || continue
  for ck in $CHECKS; do
    row="$(awk -F'\t' -v n="$name" -v c="$ck" 'NR>1 && $1==n && $2==c { print; exit }' "$OUT/matrix.tsv")"
    if [ -z "$row" ]; then
      printf '%s\t%s\tMISSING\t-\t0\tno result recorded\t-\tnone\n' "$name" "$ck" >>"$cells"
      printf '%s\t%s\tmissing\tno result recorded\n' "$name" "$ck" >>"$problems"
      continue
    fi
    # Split with a unit-separator OFS (as run.sh's verdict does): IFS tabs
    # collapse, shifting paths when first_error is empty.
    IFS=$'\x1f' read -r _c _k st base secs err log <<<"$(printf '%s' "$row" | awk -F'\t' -v OFS=$'\x1f' '{ print $1, $2, $3, $4, $5, $6, $7 }')"
    wv=none
    case "$st" in
      FAIL|TIMEOUT)
        CORPUS_RELEASE_TAG="${RC_TAG:-}" "$HERE/waived.sh" "$KNOWN" "$name" "$ck" "$OUT/$log" "$st"; rc=$?
        case $rc in
          0) wv=waived;; 3) wv=expired;; *) wv=unwaived;;
        esac
        if [ "$wv" != unwaived ]; then
          printf '%s\t%s\t%s\n' "$name" "$ck" "$(awk -F'\t' -v c="$name" -v k="$ck" '$0 !~ /^#/ && $1==c && $2==k { print; exit }' "$KNOWN")" >>"$waivers"
        fi
        case $wv in
          expired) printf '%s\t%s\texpired-waiver\t%s %s waiver expired or has no expiry for release %s\n' "$name" "$ck" "$name" "$ck" "${RC_TAG:-?}" >>"$problems";;
          unwaived) printf '%s\t%s\tfailed\t%s without a waiver (baseline %s): %s\n' "$name" "$ck" "$st" "$base" "$err" >>"$problems";;
        esac;;
      SKIP) printf '%s\t%s\tmissing\tSKIP: %s\n' "$name" "$ck" "$err" >>"$problems";;
      PASS|N/A) ;;
      *) printf '%s\t%s\tfailed\tunknown status %s\n' "$name" "$ck" "$st" >>"$problems";;
    esac
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$ck" "$st" "$base" "$secs" "$err" "$log" "$wv" >>"$cells"
  done
done <"$OUT/selected.tsv"

jq -n \
  --arg mode "$MODE" --arg tag "${RC_TAG:-}" --arg commit "${RC_GOSX_COMMIT:-}" \
  --argjson dirty "${RC_GOSX_DIRTY:-false}" --arg ref "${RC_GOSX_REF:-}" \
  --arg version "${RC_GOSX_VERSION:-}" --arg selection "${RC_SELECTION:-}" \
  --argjson baseline "${RC_BASELINE:-false}" --argjson partial "${RC_PARTIAL:-false}" \
  --argjson budget "${RC_BUDGET:-0}" --argjson active "${RC_ACTIVE:-0}" \
  --arg go "${RC_GO:-}" --arg runner "${RC_RUNNER_VERSION:-}" --arg date "${RC_DATE:-}" \
  --rawfile selected "$OUT/selected.tsv" --rawfile consumers "$OUT/consumers.tsv" \
  --rawfile cells "$cells" --rawfile waivers "$waivers" --rawfile problems "$problems" '
  def rows($s): $s | split("\n") | map(select(length > 0) | split("\t"));
  (rows($consumers) | .[1:] | map({key: .[0], value: {commit: .[2], pinned_gosx: .[3]}}) | from_entries) as $cm
  | rows($cells) as $c
  | {
    schema: 1,
    runner_version: $runner,
    mode: $mode,
    release_tag: (if $tag == "" then null else $tag end),
    selection: $selection,
    baseline: $baseline,
    partial: $partial,
    generated_at: $date,
    go: $go,
    budget_seconds: $budget,
    check_seconds: $active,
    gosx: {commit: $commit, dirty: $dirty, ref: (if $ref == "" then null else $ref end), version: $version},
    consumers: (rows($selected) | map(. as $s | {
      name: $s[0], set: $s[1], public: ($s[2] == "yes"), ref: $s[3],
      commit: ($cm[$s[0]].commit // null),
      pinned_gosx: ($cm[$s[0]].pinned_gosx // null),
      checks: ($c | map(select(.[0] == $s[0]) | {
        check: .[1], status: .[2], baseline: .[3], seconds: (.[4] | tonumber),
        detail: .[5], log: .[6], waiver: .[7]
      }))
    })),
    waivers: (rows($waivers) | map({
      consumer: .[0], check: .[1],
      reason: .[4], tests: (if (.[5] // "-") == "-" or .[5] == "" then null else (.[5] | split(",")) end),
      expires: (.[6] // null),
      known_row: (.[2:] | join("\t"))
    })),
    problems: (rows($problems) | map({consumer: .[0], check: .[1], kind: .[2], detail: .[3]})),
    complete: (rows($problems) | length == 0)
  }' >"$OUT/receipt.json" || { echo "receipt: jq failed" >&2; exit 2; }

echo "receipt: $OUT/receipt.json" >&2
[ "$MODE" = release ] || exit 0
if [ -s "$problems" ]; then
  echo "release gate FAILED for ${RC_TAG:-?}: the corpus run is not complete evidence" >&2
  while IFS=$'\t' read -r c k kind detail; do
    printf '  %s %s (%s): %s\n' "$c" "$k" "$kind" "$detail" >&2
  done <"$problems"
  exit 1
fi
echo "release gate ok for ${RC_TAG:-?}: every required cell passed or has an unexpired waiver" >&2
