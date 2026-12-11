#!/usr/bin/env bash
# Decide whether a failing corpus check is covered by known.tsv.
# usage: waived.sh KNOWN_TSV CONSUMER CHECK [LOGFILE] [STATUS]
# STATUS is the matrix cell status (FAIL or TIMEOUT). A named-test waiver
# only excuses a completed FAIL: a TIMEOUT log that happens to contain a
# listed test failure earlier says nothing about the hung package.
# Exit 0 when the failure is waived, 1 when it is not, 3 when a row matches but
# its waiver has expired. Expiry is only judged when CORPUS_RELEASE_TAG is set
# (release mode); everyday runs ignore the expires column.
#
# known.tsv columns: consumer, check, reason, tests, expires.
#   - expires: the first release (vMAJOR.MINOR.PATCH) the waiver no longer
#     covers. A release at or after it fails. Release mode also treats a
#     missing or malformed value as expired.
#   - tests empty or "-": the whole check is waived (any failure of that check).
#   - tests set: comma-separated "package:TestName" entries, the package as
#     `go test` prints it (for example gridiron-2000/app/admin:TestFoo). The
#     check is waived only if the log shows at least one failing test, every
#     failing top-level test is listed, and every FAIL package line has a named
#     failing test (a build failure, panic or timeout is not waived).
set -uo pipefail
known="${1:?known.tsv}"; consumer="${2:?consumer}"; check="${3:?check}"; log="${4:-}"; cell_status="${5:-FAIL}"

row="$(awk -F'\t' -v c="$consumer" -v k="$check" '$0 !~ /^#/ && $1==c && $2==k { print; exit }' "$known")"
[ -n "$row" ] || exit 1
tests="$(printf '%s' "$row" | awk -F'\t' '{ print $4 }')"
expires="$(printf '%s' "$row" | awk -F'\t' '{ print $5 }')"
if [ -n "${CORPUS_RELEASE_TAG:-}" ]; then
  case "$expires" in
    v[0-9]*.[0-9]*.[0-9]*) ;;
    *) exit 3;;
  esac
  [ "$(printf '%s\n%s\n' "$CORPUS_RELEASE_TAG" "$expires" | sort -V | head -n1)" != "$expires" ] || exit 3
fi
[ "$tests" != - ] || tests=""
[ -n "$tests" ] || exit 0
# Whole-check waivers (no tests listed) may excuse a timeout; named-test
# waivers may not.
[ "$cell_status" != TIMEOUT ] || exit 1
[ -n "$log" ] && [ -f "$log" ] || exit 1

awk -v tests="$tests" '
  BEGIN { n = split(tests, t, ","); for (i = 1; i <= n; i++) allow[t[i]] = 1 }
  /^--- FAIL: / { name = $3; pend[++np] = name; next }
  /^FAIL\t/ && $0 !~ /^FAIL$/ {
    pkg = $2
    if (np == 0) { bad = 1 }             # package failed with no named test
    for (i = 1; i <= np; i++) { seen++; if (!((pkg ":" pend[i]) in allow)) bad = 1 }
    np = 0; next
  }
  END { exit (bad || seen == 0 || np > 0) ? 1 : 0 }
' "$log"
