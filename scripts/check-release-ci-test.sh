#!/usr/bin/env sh
# check-release-ci.sh against a fake gh: the runs of each workflow, newest first,
# as gh prints them.
set -eu

script_dir="$(CDPATH= cd "$(dirname "$0")" && pwd)"
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT INT TERM

cat >"${tmp_dir}/gh" <<'GH'
#!/usr/bin/env sh
# The ci run is looked up by commit and the arm64 run by branch.
case "$*" in
	*"--workflow ci.yml --commit abc123 "*) printf '%s' "$FAKE_CI" ;;
	*"--workflow determinism-arm64.yml --branch main "*) printf '%s' "$FAKE_ARM64" ;;
	*) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
GH
chmod +x "${tmp_dir}/gh"

expect() {
	want="$1"
	label="$2"
	got=0
	FAKE_CI="$3" FAKE_ARM64="$4" PATH="${tmp_dir}:${PATH}" \
		sh "${script_dir}/check-release-ci.sh" --repo o/r ${ci_only} --commit abc123 >"${tmp_dir}/out" 2>&1 || got=$?
	if [ "$got" -ne "$want" ]; then
		echo "check-release-ci-test: ${label}: exit ${got}, want ${want}" >&2
		cat "${tmp_dir}/out" >&2
		exit 1
	fi
}

ci_only=""
pass="push completed success https://example.test/1"
failure="push completed failure https://example.test/2"
pull="pull_request completed success https://example.test/3"
expect 0 "both passed" "$pass" "$pass"
expect 0 "a manual run passed" "workflow_dispatch completed success https://example.test/1" "$pass"
expect 1 "ci failed" "$failure" "$pass"
expect 1 "ci cancelled" "push completed cancelled https://example.test/1" "$pass"
expect 1 "ci skipped" "push completed skipped https://example.test/1" "$pass"
expect 1 "ci running" "push in_progress  https://example.test/1" "$pass"
expect 1 "ci never ran" "" "$pass"
expect 1 "ci failed after a pass" "$(printf '%s\n%s' "$failure" "$pass")" "$pass"
expect 0 "ci passed after a failure" "$(printf '%s\n%s' "$pass" "$failure")" "$pass"
expect 1 "ci ran for a pull request only" "$pull" "$pass"
expect 1 "ci failed before a pull request run passed" "$(printf '%s\n%s' "$pull" "$failure")" "$pass"
expect 0 "ci passed before a pull request run failed" \
	"$(printf '%s\n%s' "pull_request completed failure https://example.test/3" "$pass")" "$pass"
expect 1 "arm64 failed on an earlier commit" "$pass" "$failure"
expect 1 "arm64 never ran" "$pass" ""

ci_only="--ci-only"
expect 0 "ci passed, arm64 not asked" "$pass" "$failure"
expect 1 "ci failed, arm64 not asked" "$failure" "$pass"
expect 1 "ci ran for a pull request only, arm64 not asked" "$pull" "$pass"

echo "check-release-ci-test: passed"
