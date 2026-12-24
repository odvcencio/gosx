#!/usr/bin/env sh
# Refuse to release a commit that CI has not passed.
#
# release-governed.yml runs Go tests and builds only. JavaScript, WASM, browser,
# race and nested-module checks run in ci.yml, and v0.68.0, v0.69.0 and v0.69.1
# shipped while those were red. This needs the newest ci run for the commit to
# have passed. determinism-arm64 runs only when its paths change, so its newest
# run on the default branch must have passed, whichever commit started it.
set -eu

usage() {
	echo "usage: check-release-ci.sh --repo OWNER/NAME --commit SHA [--default-branch BRANCH]" >&2
	exit 2
}

repo=""
commit=""
branch="main"
while [ "$#" -gt 0 ]; do
	[ "$#" -ge 2 ] || usage
	case "$1" in
		--repo) repo="$2" ;;
		--commit) commit="$2" ;;
		--default-branch) branch="$2" ;;
		*) usage ;;
	esac
	shift 2
done
if [ -z "$repo" ] || [ -z "$commit" ]; then
	usage
fi

# check WORKFLOW GH_FLAG VALUE: the newest matching run must have passed.
failed=0
check() {
	run="$(gh run list --repo "$repo" --workflow "$1" "$2" "$3" --limit 1 \
		--json status,conclusion,url --jq '.[0] // empty | "\(.status) \(.conclusion) \(.url)"')"
	case "$run" in
		"completed success "*) echo "check-release-ci: $1 passed: ${run##* }" ;;
		"")
			echo "check-release-ci: $1 has no run for $3; start one with: gh workflow run $1 --repo ${repo} --ref ${branch}" >&2
			failed=1
			;;
		*)
			echo "check-release-ci: $1 has not passed: ${run}" >&2
			failed=1
			;;
	esac
}

check ci.yml --commit "$commit"
check determinism-arm64.yml --branch "$branch"

if [ "$failed" -ne 0 ]; then
	echo "check-release-ci: not releasing ${commit}" >&2
	exit 1
fi
