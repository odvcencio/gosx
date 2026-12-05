#!/bin/bash
# Self-test for receipt.sh and the Go validator, using fake run output (no consumers are fetched).
# Run: scripts/corpus/receipt_test.sh
set -uo pipefail
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
D="$(mktemp -d)"; trap 'rm -rf "$D"' EXIT
fails=0
SHA=0123456789abcdef0123456789abcdef01234567

printf 'game\turl\tmain\t.\t./...\t./...\t./...\t8m\t./client\tno\nlib\turl\tmain\t.\t./...\t-\t-\t8m\t-\tno\n' >"$D/manifest.tsv"
printf 'game\ttest\treason\t-\tv0.64.0\n' >"$D/known-live.tsv"
printf 'game\ttest\treason\t-\tv0.63.0\n' >"$D/known-expired.tsv"
: >"$D/known-none.tsv"

# mkrun NAME: start a passing run for game and lib; callers then edit matrix.tsv.
mkrun() {
  local o="$D/$1"; mkdir -p "$o/logs"
  printf 'game\tgames\tno\tmain\nlib\tgames\tno\tmain\n' >"$o/selected.tsv"
  printf 'consumer\tref\tcommit\tpinned_gosx\tpublic\ngame\tmain\taaa\tv0.62.0\tno\nlib\tmain\tbbb\tv0.62.0\tno\n' >"$o/consumers.tsv"
  {
    printf 'consumer\tcheck\tstatus\tbaseline\tseconds\tfirst_error\tlog\n'
    for ck in resolve build vet test wasm; do printf 'game\t%s\tPASS\t-\t1\t\tlogs/game-%s.log\n' "$ck" "$ck"; done
    for ck in resolve build; do printf 'lib\t%s\tPASS\t-\t1\t\tlogs/lib-%s.log\n' "$ck" "$ck"; done
    for ck in vet test wasm; do printf 'lib\t%s\tN/A\t-\t0\t\tlogs/lib-%s.log\n' "$ck" "$ck"; done
  } >"$o/matrix.tsv"
  echo "$o"
}
setcell() { # out consumer check status baseline err
  awk -F'\t' -v OFS='\t' -v c="$2" -v k="$3" -v s="$4" -v b="$5" -v e="$6" '$1==c && $2==k { $3=s; $4=b; $6=e } { print }' "$1/matrix.tsv" >"$1/m.new" && mv "$1/m.new" "$1/matrix.tsv"
}
runreceipt() { # out known tag
  RC_MODE=release RC_TAG="$3" RC_GOSX_COMMIT=$SHA RC_GOSX_DIRTY=false RC_GOSX_VERSION=v0.62.0 RC_SELECTION=games \
    RC_BASELINE=true RC_PARTIAL=false RC_BUDGET=3600 RC_ACTIVE=10 RC_RUNNER_VERSION=2 RC_GO=go1.26 RC_DATE=2026-12-05T00:00:00Z \
    "$HERE/receipt.sh" "$1" "$2" 2>"$1/stderr"
}
validate() { # out commit tag
  (cd "$REPO" && GOWORK=off go run ./scripts/corpus/receipt -receipt "$1/receipt.json" -commit "$2" -tag "$3" -manifest "$D/manifest.tsv") >"$1/validate.out" 2>&1
}
check() { # name want-rc got-rc [file pattern]
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: exit $3, want $2"; fails=$((fails+1)); fi
}
mention() { # name file pattern
  if grep -q -- "$3" "$2"; then echo "ok   $1"; else echo "FAIL $1: no '$3' in $2"; sed 's/^/     /' "$2"; fails=$((fails+1)); fi
}

o="$(mkrun complete)"; runreceipt "$o" "$D/known-none.tsv" v0.63.0; check "complete run passes the gate" 0 $?
jq -e '.complete == true and .gosx.commit == "'$SHA'" and .runner_version == "2" and (.consumers | length) == 2' "$o/receipt.json" >/dev/null; check "receipt carries commit, runner version, consumers" 0 $?
validate "$o" $SHA v0.63.0; check "validator accepts the complete receipt" 0 $?
validate "$o" fedcba9876543210fedcba9876543210fedcba98 v0.63.0; check "validator rejects a receipt for another commit" 1 $?
mention "  names the commit mismatch" "$o/validate.out" "receipt is for GoSX commit"
validate "$o" $SHA v0.64.0; check "validator rejects a receipt for another tag" 1 $?

o="$(mkrun fetchfail)"; for ck in resolve build vet test wasm; do setcell "$o" game $ck SKIP - "clone/fetch failed: fatal: no such host"; done
sed -i '/^game\t/d' "$o/consumers.tsv"
runreceipt "$o" "$D/known-none.tsv" v0.63.0; check "fetch failure fails the gate" 1 $?
mention "  names the cell and the reason" "$o/stderr" "game build (missing): SKIP: clone/fetch failed"
validate "$o" $SHA v0.63.0; check "validator rejects the fetch-failure receipt" 1 $?

o="$(mkrun budget)"; setcell "$o" game test SKIP - "time budget 3600s spent"; setcell "$o" game wasm SKIP - "time budget 3600s spent"
runreceipt "$o" "$D/known-none.tsv" v0.63.0; check "budget exhaustion fails the gate" 1 $?
mention "  names the budget" "$o/stderr" "game wasm (missing): SKIP: time budget 3600s spent"
validate "$o" $SHA v0.63.0; check "validator rejects the budget receipt" 1 $?

o="$(mkrun neverpassed)"; setcell "$o" game build FAIL FAIL "boom.go:1: x"; echo 'FAIL' >"$o/logs/game-build.log"
runreceipt "$o" "$D/known-none.tsv" v0.63.0; check "a baseline that never passed does not excuse a failure" 1 $?
mention "  says there is no waiver" "$o/stderr" "FAIL without a waiver (baseline FAIL)"
validate "$o" $SHA v0.63.0; check "validator rejects it too" 1 $?

o="$(mkrun waived)"; setcell "$o" game test FAIL PASS "x"
runreceipt "$o" "$D/known-live.tsv" v0.63.0; check "an unexpired waiver passes the gate" 0 $?
jq -e '.waivers[0].expires == "v0.64.0" and (.waivers[0].known_row | startswith("game\ttest"))' "$o/receipt.json" >/dev/null; check "receipt records the waiver and its known.tsv row" 0 $?
validate "$o" $SHA v0.63.0; check "validator accepts an unexpired waiver" 0 $?

o="$(mkrun expired)"; setcell "$o" game test FAIL PASS "x"
runreceipt "$o" "$D/known-expired.tsv" v0.63.0; check "an expired waiver fails the gate" 1 $?
mention "  names the expiry" "$o/stderr" "game test (expired-waiver)"
validate "$o" $SHA v0.63.0; check "validator rejects an expired waiver" 1 $?

o="$(mkrun everyday)"; setcell "$o" game build SKIP - "time budget"
RC_MODE=check "$HERE/receipt.sh" "$o" "$D/known-none.tsv" 2>/dev/null; check "check mode writes a receipt and does not judge" 0 $?
jq -e '.complete == false and .mode == "check"' "$o/receipt.json" >/dev/null; check "check-mode receipt says it is incomplete" 0 $?
validate "$o" $SHA v0.63.0; check "validator rejects a check-mode receipt" 1 $?

# evidence.sh: the status must be newest, successful and bound to this receipt.
o="$D/complete"; rj="$o/receipt.json"
digest="$("$HERE/evidence.sh" digest "$rj")"
[ "$("$HERE/evidence.sh" status "$rj")" = "receipt sha256=$digest" ]; check "status description carries the digest" 0 $?
mkstatus() { printf '%s\n' "$1" >"$D/statuses.json"; }
ev() { "$HERE/evidence.sh" verify "$rj" "$D/statuses.json" $SHA v0.63.0 "$D/manifest.tsv" >"$D/ev.out" 2>&1; }
mkstatus '[{"context":"ci/corpus-release","state":"success","description":"receipt sha256='$digest'"}]'
ev; check "evidence: matching success status and receipt" 0 $?
mkstatus '[{"context":"ci/other","state":"success","description":"x"}]'
ev; check "evidence: no corpus status" 1 $?
mention "  says to post one" "$D/ev.out" "no ci/corpus-release status"
mkstatus '[{"context":"ci/corpus-release","state":"failure","description":"receipt sha256='$digest'"},{"context":"ci/corpus-release","state":"success","description":"receipt sha256='$digest'"}]'
ev; check "evidence: a newer failure status overrides an older success" 1 $?
mkstatus '[{"context":"ci/corpus-release","state":"success","description":"receipt sha256=deadbeef"}]'
ev; check "evidence: status bound to another receipt" 1 $?
mention "  names the digest mismatch" "$D/ev.out" "supplied receipt is sha256="

exit $((fails > 0))
