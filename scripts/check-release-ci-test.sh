#!/usr/bin/env sh
# check-release-ci.sh against a fake gh: one run per workflow, as gh prints it.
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
		sh "${script_dir}/check-release-ci.sh" --repo o/r --commit abc123 >"${tmp_dir}/out" 2>&1 || got=$?
	if [ "$got" -ne "$want" ]; then
		echo "check-release-ci-test: ${label}: exit ${got}, want ${want}" >&2
		cat "${tmp_dir}/out" >&2
		exit 1
	fi
}

pass="completed success https://example.test/1"
expect 0 "both passed" "$pass" "$pass"
expect 1 "ci failed" "completed failure https://example.test/1" "$pass"
expect 1 "ci cancelled" "completed cancelled https://example.test/1" "$pass"
expect 1 "ci skipped" "completed skipped https://example.test/1" "$pass"
expect 1 "ci running" "in_progress  https://example.test/1" "$pass"
expect 1 "ci never ran" "" "$pass"
expect 1 "arm64 failed on an earlier commit" "$pass" "completed failure https://example.test/2"
expect 1 "arm64 never ran" "$pass" ""

echo "check-release-ci-test: passed"
