#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
# Nothing set for the calling job may reach the fixtures or its summary page.
unset GITHUB_STEP_SUMMARY COMMIT_BUILD_CAP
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
# Over the limit the newest commits are still built, and the rest are named.
COMMIT_BUILD_CAP=2 run 1 "broken-build does not pass: go build" "$base" HEAD
COMMIT_BUILD_CAP=1 run 0 "3 commits are over the limit of 1" "$base" HEAD
grep -q "not built: .* good, .* broken-build" "$tmp/out" || { echo "check-commits-build-test: the commits left out are not named" >&2; cat "$tmp/out" >&2; exit 1; }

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

# The tests of a package that imports a changed one must still compile.
git reset -q --hard "$base"
mkdir user
printf 'package user\n' >user/user.go
printf 'package user_test\n\nimport (\n\t"testing"\n\n\t"example.test/m"\n)\n\nfunc TestOne(t *testing.T) { _ = m.One() }\n' >user/user_test.go
commit importer
importer=$(git rev-parse HEAD)
printf 'package m\n\nfunc Uno() int { return 1 }\n' >m.go
commit renamed
run 1 "renamed does not pass: go vet" "$importer" HEAD

# So must a nested module that uses the root one.
git reset -q --hard "$base"
mkdir nested
printf 'module example.test/m/nested\n\ngo 1.24\n\nrequire example.test/m v0.0.0\n\nreplace example.test/m => ../\n' >nested/go.mod
printf 'package nested\n\nimport "example.test/m"\n\nvar V = m.One()\n' >nested/nested.go
commit with-nested
nested=$(git rev-parse HEAD)
printf 'package m\n\nfunc Uno() int { return 1 }\n' >m.go
commit renamed-for-nested
run 1 "renamed-for-nested does not pass: go vet in nested" "$nested" HEAD

# A root go.mod change rechecks the nested modules that build against it. The
# finding that is already there shows that the module was checked.
git reset -q --hard "$base"
mkdir nested
printf 'module example.test/m/nested\n\ngo 1.24\n\nrequire example.test/m v0.0.0\n\nreplace example.test/m => ..\n' >nested/go.mod
printf 'package nested\n\nimport "fmt"\n\nfunc Say() { fmt.Printf("%%d", "text") }\n' >nested/nested.go
commit nested-finding
nested=$(git rev-parse HEAD)
printf '\n// changed\n' >>go.mod
commit go-mod
run 0 "go vet in nested (.) already fails" "$nested" HEAD

# A change under client/ must leave the browser bundles buildable.
git reset -q --hard "$base"
mkdir -p cmd/buildbootstrap client
cat >cmd/buildbootstrap/main.go <<'EOF'
package main

import (
	"bytes"
	"fmt"
	"os"
)

func main() {
	if source, _ := os.ReadFile("client/a.ts"); bytes.Contains(source, []byte("= ;")) {
		fmt.Println("client/a.ts: Unexpected \";\"")
		os.Exit(1)
	}
}
EOF
printf 'const a = 1;\n' >client/a.ts
commit with-bundles
bundles=$(git rev-parse HEAD)
printf 'const a = ;\n' >client/a.ts
commit broken-bundle
run 1 "broken-bundle does not pass: the browser bundle build" "$bundles" HEAD

# A finding that was there before is not blamed on the next commit, but a new
# one in the same package is.
git reset -q --hard "$base"
mkdir old
printf 'package old\n\nimport "fmt"\n\nfunc Say() { fmt.Printf("%%d", "text") }\n' >old/old.go
commit older-finding
older=$(git rev-parse HEAD)
printf 'package old\n\nfunc More() {}\n' >old/more.go
commit innocent
run 0 "none adds a build or go vet failure" "$older" HEAD
printf 'package old\n\nimport "fmt"\n\nfunc Again() { fmt.Printf("%%s", 1) }\n' >old/again.go
commit second-finding
run 1 "second-finding does not pass: go vet" "$older" HEAD

# A commit subject cannot give the CI runner a command.
git reset -q --hard "$base"
printf 'package m\n\nfunc Four() int { return missing }\n' >four.go
commit '##[error]injected ::add-mask::x'
run 1 "does not pass" "$base" HEAD
if grep -qE '##\[|::add-mask' "$tmp/out"; then
	echo "check-commits-build-test: a commit subject reached the output as a runner command" >&2
	exit 1
fi

# A break in a commit that was left out is not excused in the checked ones.
git reset -q --hard "$base"
printf 'package m\n\nfunc Five() int { return missing }\n' >five.go
commit early-break
printf 'a\n' >a.txt
commit later-a
printf 'b\n' >b.txt
commit later-b
COMMIT_BUILD_CAP=2 run 1 "does not pass: go build" "$base" HEAD

# Merging the main branch does not blame the author for what main already has.
git reset -q --hard "$base"
git checkout -q -b main-side
mkdir theirs
printf 'package theirs\n\nimport "fmt"\n\nfunc Say() { fmt.Printf("%%d", "text") }\n' >theirs/theirs.go
commit main-finding
git checkout -q -b work "$base"
printf 'mine\n' >mine.txt
commit mine
git merge -q --no-ff -m "merge main" main-side
run 0 "none adds a build or go vet failure" main-side HEAD
git checkout -q --detach

# A file that a test embeds can be renamed away without a Go change.
git reset -q --hard "$base"
mkdir -p data/testdata
printf 'package data\n' >data/data.go
printf 'package data\n\nimport (\n\t_ "embed"\n\t"testing"\n)\n\n//go:embed testdata/x.txt\nvar x string\n\nfunc TestX(t *testing.T) { _ = x }\n' >data/data_test.go
printf 'x\n' >data/testdata/x.txt
commit with-data
data=$(git rev-parse HEAD)
git mv data/testdata/x.txt data/testdata/y.txt
commit renamed-data
run 1 "renamed-data does not pass: go vet" "$data" HEAD

# export-ignore must not hide a file from the check.
git reset -q --hard "$base"
mkdir app
printf 'package app\n\nfunc X() int { return missing }\n' >app/x.go
printf 'app/x.go export-ignore\n' >.gitattributes
printf 'package app\n' >app/doc.go
commit hidden
run 1 "hidden does not pass: go build" "$base" HEAD

# A folder name cannot command the runner, and a space must not skip a module.
for name in 'a##[error]b' 'my app'; do
	git reset -q --hard "$base"
	mkdir "$name"
	printf 'module example.test/other\n\ngo 1.24\n' >"$name/go.mod"
	printf 'package other\n\nfunc X() int { return missing }\n' >"$name/x.go"
	commit "odd-folder"
	run 1 "odd-folder does not pass" "$base" HEAD
	if grep -qF '##[' "$tmp/out"; then
		echo "check-commits-build-test: a folder name reached the output as a runner command" >&2
		exit 1
	fi
done

# TypeScript outside client/ goes into the bundles too.
git reset -q --hard "$base"
mkdir -p cmd/buildbootstrap server
cat >cmd/buildbootstrap/main.go <<'EOF'
package main

import (
	"bytes"
	"os"
)

func main() {
	if source, _ := os.ReadFile("server/a.ts"); bytes.Contains(source, []byte("= ;")) {
		os.Exit(1)
	}
}
EOF
printf 'const a = 1;\n' >server/a.ts
commit with-server-script
scripts=$(git rev-parse HEAD)
printf 'const a = ;\n' >server/a.ts
commit broken-server-script
run 1 "broken-server-script does not pass: the browser bundle build" "$scripts" HEAD

run 2 "commit not found" nowhere HEAD
run 2 "usage" "$base"

echo "check-commits-build-test: all checks passed"
