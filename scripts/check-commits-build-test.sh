#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
repo=$tmp/repo
git init -q "$repo"
cd "$repo"
git config user.email test@example.invalid
git config user.name Test

commit() {
	git add -A
	git commit -qm "$1"
}
run() { # want-status want-text args...
	local want=$1 text=$2 status=0
	shift 2
	"$script_dir/check-commits-build.sh" "$@" >"$tmp/out" 2>&1 || status=$?
	if [ "$status" != "$want" ] || ! grep -qF -- "$text" "$tmp/out"; then
		echo "check-commits-build-test: want status $want and '$text', got status $status:" >&2
		cat "$tmp/out" >&2
		exit 1
	fi
}

printf 'module example.test/m\n\ngo 1.24\n' >go.mod
printf 'package m\n\nfunc One() int { return 1 }\n' >m.go
commit base
base=$(git rev-parse HEAD)

printf 'package m\n\nfunc Two() int { return One() + 1 }\n' >two.go
commit good
run 0 "all 1 commit(s) build" "$base" HEAD

# A broken commit that a later one repairs still fails, and is the one named.
printf 'package m\n\nfunc Three() int { return missing }\n' >three.go
commit broken-build
printf 'package m\n\nfunc Three() int { return 3 }\n' >three.go
commit repaired
run 1 "broken-build does not pass: go build" "$base" HEAD
COMMIT_BUILD_CAP=2 run 0 "3 commits are over the limit of 2" "$base" HEAD

git reset -q --hard "$base"
mkdir sub
printf 'package sub\n\nimport "fmt"\n\nfunc Say() { fmt.Printf("%%d", "text") }\n' >sub/sub.go
commit bad-vet
run 1 "bad-vet does not pass: go vet sub" "$base" HEAD

git reset -q --hard "$base"
mkdir web
printf '//go:build js\n\npackage web\n' >web/web.go
commit other-system
run 0 "all 1 commit(s) build" "$base" HEAD

run 2 "commit not found" nowhere HEAD
run 2 "usage" "$base"

echo "check-commits-build-test: all checks passed"
