#!/usr/bin/env bash
# Every commit of a pull request must compile, or git bisect breaks on main.
#
#   check-commits-build.sh BASE HEAD
#
# For each commit in BASE..HEAD, oldest first, it runs `go build ./...` and
# `go vet` on the packages the commit changes, and names the first commit that
# fails. Each commit is unpacked into a temporary folder, so the checkout is not
# touched. Over COMMIT_BUILD_CAP commits (default 20) it warns and passes, to
# bound CI time: one commit took 15 to 35 s on a busy 6-CPU machine.
set -euo pipefail

if [ $# -ne 2 ]; then
	echo "usage: $0 BASE HEAD" >&2
	exit 2
fi
repo=$(git rev-parse --show-toplevel)
base=$1 head=$2
cap=${COMMIT_BUILD_CAP:-20}
for ref in "$base" "$head"; do
	git -C "$repo" rev-parse --verify --quiet "$ref^{commit}" >/dev/null ||
		{ echo "check-commits-build: commit not found: $ref (fetch the full history)" >&2; exit 2; }
done

commits=$(git -C "$repo" rev-list --reverse --topo-order "$base..$head")
count=$(printf '%s' "$commits" | grep -c . || true)
if [ "$count" -eq 0 ]; then
	echo "check-commits-build: no commits between $base and $head"
	exit 0
fi
if [ "$count" -gt "$cap" ]; then
	message="$count commits are over the limit of $cap, so they were not built one by one. Squash them, or merge with \"Squash and merge\"."
	echo "::warning::check-commits-build: $message"
	if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "$message" >>"$GITHUB_STEP_SUMMARY"; fi
	exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# The same path for every commit lets the Go cache reuse unchanged packages.
tree=$work/tree
export GOWORK=off

fail() {
	echo "check-commits-build: commit $(git -C "$repo" log -1 --format='%h %s' "$1") does not pass: $2" >&2
	echo "Fix that commit itself (git rebase -i $base), not only a later one, then push again." >&2
	exit 1
}

# module_of prints the folder of the go.mod that owns a folder of the tree.
module_of() {
	local dir=$1
	while [ "$dir" != . ] && [ ! -f "$tree/$dir/go.mod" ]; do dir=$(dirname "$dir"); done
	echo "$dir"
}

for commit in $commits; do
	echo "check-commits-build: $(git -C "$repo" log -1 --format='%h %s' "$commit")"
	rm -rf "$tree"
	mkdir "$tree"
	git -C "$repo" archive "$commit" | tar -x -C "$tree"
	(cd "$tree" && go build ./...) || fail "$commit" "go build ./..."

	# Folders whose Go files this commit changes, against its first parent.
	dirs=$(git -C "$repo" diff-tree -r --root --no-commit-id --name-only --no-renames -m --first-parent "$commit" -- '*.go' |
		while IFS= read -r file; do dirname "$file"; done | sort -u)
	for dir in $dirs; do
		# Deleted folders and testdata have nothing to vet.
		[ -d "$tree/$dir" ] || continue
		case "/$dir/" in */testdata/* | */vendor/* | */_* | */.*/*) continue ;; esac
		module=$(module_of "$dir")
		if [ "$module" = . ]; then pkg=./$dir; else pkg=./${dir#"$module"}; fi
		pkg=${pkg//\/\//\/}
		# A folder built only for another system (js/wasm, Windows) is skipped.
		files=$(cd "$tree/$module" && go list -e -f '{{len .GoFiles}}{{len .CgoFiles}}{{len .TestGoFiles}}{{len .XTestGoFiles}}' "$pkg")
		[ "$files" != 0000 ] || continue
		(cd "$tree/$module" && go vet "$pkg") || fail "$commit" "go vet $dir"
	done
done
echo "check-commits-build: all $count commit(s) build and pass go vet"
