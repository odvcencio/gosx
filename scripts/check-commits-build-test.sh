#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# In CI these would reach the fixtures, and their warnings the job summary.
unset GITHUB_STEP_SUMMARY COMMIT_BUILD_CAP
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
run 0 "all 1 commit(s) build and pass go vet (default build tags" "$base" HEAD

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

# A break in a commit that was left out is not excused in the ones that are built.
git reset -q --hard "$base"
printf 'package m\n\nfunc Five() int { return missing }\n' >five.go
commit left-out-break
git commit -q --allow-empty -m later-1
git commit -q --allow-empty -m later-2
COMMIT_BUILD_CAP=2 run 1 "later-1 does not pass: go build" "$base" HEAD

# Nor is a branch that merged main later blamed for a finding that main had when
# the branch started and has repaired since.
git checkout -q -b main-repairs "$older"
printf 'package old\n\nfunc Say() {}\n' >old/old.go
commit repairs-the-finding
git checkout -q -b long-branch "$older"
git commit -q --allow-empty -m left-out
printf 'package old\n\nfunc More() {}\n' >old/more.go
commit touches-the-package
git merge -q --no-ff -m merge-main main-repairs
COMMIT_BUILD_CAP=2 run 0 "none adds a build or go vet failure" main-repairs HEAD

# Any TypeScript file may be part of a bundle, not only those under client/. This
# stand-in builder fails once server/b.ts exists.
git reset -q --hard "$bundles"
printf 'package main\n\nimport "os"\n\nfunc main() {\n\tif _, err := os.Stat("server/b.ts"); err == nil {\n\t\tos.Exit(1)\n\t}\n}\n' >cmd/buildbootstrap/main.go
commit builder-reads-server
reads=$(git rev-parse HEAD)
mkdir server
printf 'export const b = 1;\n' >server/b.ts
commit broken-server-script
run 1 "broken-server-script does not pass: the browser bundle build" "$reads" HEAD

# What main already reports is not blamed on a merge of main, but a finding that
# the merge itself adds is.
git reset -q --hard "$base"
git checkout -q -b main-side
mkdir drawn
printf 'package drawn\n\nimport "fmt"\n\nfunc Say() { fmt.Printf("%%d", "text") }\n' >drawn/drawn.go
commit main-finding
mainside=$(git rev-parse HEAD)
git checkout -q -b work "$base"
printf 'guide\n' >guide.md
commit guide
git merge -q --no-ff -m merge-main main-side
run 0 "none adds a build or go vet failure" "$mainside" HEAD
printf 'package drawn\n\nimport "fmt"\n\nfunc Again() { fmt.Printf("%%s", 1) }\n' >drawn/again.go
git add -A
git commit -q --amend --no-edit
run 1 "merge-main does not pass: go vet" "$mainside" HEAD

# A file that a test embeds cannot be renamed away, testdata included.
git reset -q --hard "$base"
mkdir -p data/testdata
printf 'package data\n' >data/data.go
printf 'package data\n\nimport (\n\t_ "embed"\n\t"testing"\n)\n\n//go:embed testdata/in.txt\nvar in string\n\nfunc TestIn(t *testing.T) { _ = in }\n' >data/data_test.go
printf 'x\n' >data/testdata/in.txt
commit with-data
withdata=$(git rev-parse HEAD)
git mv data/testdata/in.txt data/testdata/out.txt
commit renamed-data
run 1 "renamed-data does not pass: go vet data" "$withdata" HEAD

# export-ignore shrinks downloads; it must not hide a file from the check.
git reset -q --hard "$base"
printf 'package m\n\nfunc Six() int { return missing }\n' >six.go
printf 'six.go export-ignore\n' >.gitattributes
commit export-ignored
run 1 "export-ignored does not pass: go build" "$base" HEAD

# A nested module in a folder with a space is checked, and a folder name cannot
# give the CI runner a command.
for dir in 'my app' 'a##[error]b'; do
	git reset -q --hard "$base"
	mkdir "$dir"
	printf 'module example.test/nested\n\ngo 1.24\n' >"$dir/go.mod"
	printf 'package nested\n\nfunc N() int { return missing }\n' >"$dir/n.go"
	commit nested-folder
	run 1 "nested-folder does not pass: go vet in" "$base" HEAD
	if grep -E '^check-commits-build:.*##\[' "$tmp/out"; then
		echo "check-commits-build-test: a folder name reached the output as a runner command" >&2
		exit 1
	fi
done

run 2 "commit not found" nowhere HEAD
run 2 "usage" "$base"

echo "check-commits-build-test: all checks passed"
