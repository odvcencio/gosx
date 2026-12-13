#!/bin/sh
# Self-test for waived.sh. Run: scripts/corpus/waived_test.sh
set -u
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
D="$(mktemp -d)"; trap 'rm -rf "$D"' EXIT
fails=0
expect() { # want name consumer check log
  local want="$1" name="$2"; shift 2
  "$HERE/waived.sh" "$D/known.tsv" "$@"; local got=$?
  if [ "$got" = "$want" ]; then echo "ok   $name"; else echo "FAIL $name: exit $got, want $want"; fails=$((fails+1)); fi
}
printf '# header\nwhole\ttest\twhole-check waiver\nwhole\tvet\tother\nnamed\ttest\treason\tapp/x:TestA,app/x:TestB\n' >"$D/known.tsv"
printf -- '--- FAIL: TestA (0.1s)\nFAIL\nFAIL\tapp/x\t0.2s\nok  \tapp/y\t0.1s\n' >"$D/a.log"
printf -- '--- FAIL: TestA (0.1s)\n--- FAIL: TestB (0.1s)\nFAIL\nFAIL\tapp/x\t0.2s\n' >"$D/ab.log"
printf -- '--- FAIL: TestA (0.1s)\n--- FAIL: TestC (0.1s)\nFAIL\nFAIL\tapp/x\t0.2s\n' >"$D/ac.log"
printf -- '--- FAIL: TestA (0.1s)\nFAIL\nFAIL\tapp/z\t0.2s\n' >"$D/otherpkg.log"
printf -- '--- FAIL: TestA (0.1s)\nFAIL\nFAIL\tapp/x\t0.2s\nFAIL\tapp/y [build failed]\n' >"$D/build.log"
printf 'panic: boom\nFAIL\tapp/x\t0.2s\n' >"$D/panic.log"
printf 'something odd\n' >"$D/none.log"
expect 0 "whole-check waiver needs no log"        whole test "$D/ac.log"
expect 1 "whole-check waiver is per check"        whole build "$D/ac.log"
expect 1 "unknown consumer"                       nobody test "$D/a.log"
expect 0 "named test listed"                      named test "$D/a.log"
expect 0 "two named tests listed"                 named test "$D/ab.log"
expect 1 "an unlisted test also fails"            named test "$D/ac.log"
expect 1 "same test name in another package"      named test "$D/otherpkg.log"
expect 1 "extra package fails to build"           named test "$D/build.log"
expect 1 "panic with no named test"               named test "$D/panic.log"
expect 1 "log without failures"                   named test "$D/none.log"
expect 1 "missing log"                            named test "$D/missing.log"
expect 0 "named waiver excuses completed FAIL"    named test "$D/a.log" FAIL
expect 1 "named waiver cannot excuse TIMEOUT"     named test "$D/a.log" TIMEOUT
expect 0 "whole-check waiver excuses TIMEOUT"     whole test "$D/a.log" TIMEOUT
# Expiry (release mode only: CORPUS_RELEASE_TAG set).
printf 'old\ttest\treason\t-\tv0.63.0\nlive\ttest\treason\t-\tv0.64.0\nnamedlive\ttest\treason\tapp/x:TestA\tv0.64.0\nnoexp\ttest\treason\n' >"$D/known.tsv"
export CORPUS_RELEASE_TAG=v0.63.0
expect 3 "release at the expiry release fails"      old test "$D/a.log"
expect 0 "release before expiry passes"             live test "$D/a.log"
expect 0 "named waiver before expiry"               namedlive test "$D/a.log"
expect 3 "row without expiry fails in release"      noexp test "$D/a.log"
CORPUS_RELEASE_TAG=v0.64.1 expect 3 "release after expiry fails" live test "$D/a.log"
CORPUS_RELEASE_TAG=v0.9.0 expect 0 "version order is numeric" old test "$D/a.log"
unset CORPUS_RELEASE_TAG
expect 0 "everyday run ignores expiry"              old test "$D/a.log"
expect 0 "everyday run ignores a missing expiry"    noexp test "$D/a.log"
exit $((fails > 0))
