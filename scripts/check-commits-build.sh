#!/usr/bin/env bash
# Every commit of a pull request must build, or git bisect breaks on main.
#
#   check-commits-build.sh BASE HEAD
#
# For each commit in BASE..HEAD, oldest first, it runs `go build ./...`, then
# `go vet` (which also compiles the tests) on the packages the commit changes
# and on the packages that import them, in the root and nested modules. It
# builds the browser bundles when the commit changes client/ or their builder.
# Each commit is unpacked into a temporary folder, so the checkout is not
# touched. Over COMMIT_BUILD_CAP commits (default 20) it checks the newest ones
# and names the rest, to bound CI time.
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
# Commit subjects and compiler output are untrusted: keep the CI runner from
# reading them as commands.
clean() { tr '\r' ' ' | sed -e 's/##\[/## [/g' -e 's/::/: :/g'; }
describe() { git -C "$repo" log -1 --format='%h %s' "$1" | clean; }

checked=$count
skipped=""
if [ "$count" -gt "$cap" ]; then
	left=""
	skipped=$(printf '%s\n' "$commits" | head -n $((count - cap)))
	for commit in $skipped; do
		left="$left${left:+, }$(describe "$commit")"
	done
	message="$count commits are over the limit of $cap, so only the newest $cap are built. To have all of them checked, squash some. These were not built: $left"
	echo "::warning::check-commits-build: $message"
	if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "$message" >>"$GITHUB_STEP_SUMMARY"; fi
	commits=$(printf '%s\n' "$commits" | tail -n "$cap")
	checked=$cap
fi

work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT
# The same path for every commit lets the Go cache reuse unchanged packages.
tree=$work/tree
export GOWORK=off

unpack() {
	rm -rf "$tree"
	mkdir "$tree"
	# Not `git archive`: it leaves out files marked export-ignore.
	GIT_INDEX_FILE=$work/index git -C "$repo" read-tree "$1"
	GIT_INDEX_FILE=$work/index git -C "$repo" --work-tree="$tree" checkout-index -a -f
}

# module_of prints the folder of the go.mod that owns a folder of the tree.
module_of() {
	local dir=$1
	while [ "$dir" != . ] && [ ! -f "$tree/$dir/go.mod" ]; do dir=$(dirname "$dir"); done
	echo "$dir"
}
module_path() { awk '$1 == "module" { print $2; exit }' "$tree/$1/go.mod"; }

# plan prints the steps that check a commit: a kind, a module folder, packages.
plan() {
	local commit=$1 files file dir module root_path changed=" " whole=" " data=no list status pkgs
	echo "build ."
	# What the commit changes, against its first parent.
	files=$(git -C "$repo" -c core.quotePath=false diff-tree -r --root --no-commit-id --name-only --no-renames -m --first-parent "$commit")
	root_path=$(module_path .)
	while IFS= read -r file; do
		dir=$(dirname "$file")
		# A test may embed any other file, testdata included.
		case "$file" in *.go) ;; *) data=yes ;; esac
		# The root folder is "."; skip only what go itself skips.
		case "/${dir#.}/" in */testdata/* | */vendor/* | */_* | */.[!/]*) continue ;; esac
		case "$file" in
		go.mod | go.sum | */go.mod | */go.sum) whole="$whole$(module_of "$dir") " ;;
		*.go)
			module=$(module_of "$dir")
			if [ "$dir" = "$module" ]; then
				changed="$changed$(module_path "$module") "
			else
				changed="$changed$(module_path "$module")/${dir#"$module"/} "
			fi
			;;
		esac
	done <<<"$files"
	# The step list splits at spaces, so such a module would be passed by.
	if (cd "$tree" && find . -name go.mod -path '* *' -not -path '*/node_modules/*' -not -path '*/testdata/*' | grep -q .); then
		echo "unsupported ."
		return
	fi
	[ "$changed$whole$data" != "  no" ] || changed=""

	if [ -n "$changed" ]; then
		while IFS= read -r module; do
			# A nested module sees the root changes only if it builds against this tree.
			local all=no
			case "$whole" in *" $module "*) all=yes ;; esac
			if [ "$module" != . ] && grep -qE "$root_path( v[^ ]+)? => \.\.?(/|[[:space:]]|$)" "$tree/$module/go.mod"; then
				case "$whole" in *" . "*) all=yes ;; esac
			fi
			status=0
			list=$(cd "$tree/$module" && go list -e -f '{{.ImportPath}} {{.Dir}} {{len .GoFiles}}{{len .CgoFiles}}{{len .TestGoFiles}}{{len .XTestGoFiles}} {{len .TestEmbedPatterns}}{{len .XTestEmbedPatterns}} {{join .Imports " "}} {{join .TestImports " "}} {{join .XTestImports " "}}' ./... 2>/dev/null) || status=$?
			if [ "$status" != 0 ]; then
				echo "vet $module ./..."
				continue
			fi
			# Packages with files for this system that changed or import one that did.
			local root=$tree
			[ "$module" = . ] || root=$tree/$module
			pkgs=$(printf '%s\n' "$list" | awk -v changed="$changed" -v all="$all" -v data="$data" -v root="$root" '
				BEGIN { n = split(changed, c, " "); for (i = 1; i <= n; i++) hit[c[i]] = 1 }
				NF >= 4 && $3 != "0000" {
					use = all == "yes" || ($1 in hit) || (data == "yes" && $4 != "00")
					for (i = 5; i <= NF && !use; i++) use = ($i in hit)
					if (use) printf " .%s", substr($2, length(root) + 1)
				}')
			[ -z "$pkgs" ] || echo "vet $module$pkgs"
		done < <(cd "$tree" && find . -name go.mod -not -path '*/node_modules/*' -not -path '*/testdata/*' -not -path '*/_*' -not -path '*/vendor/*' |
			sed -e 's,/go\.mod$,,' -e 's,^\./,,' | sort)
	fi

	if [ -d "$tree/cmd/buildbootstrap" ] && grep -qE '^(client|cmd/buildbootstrap|internal/runtimebundle|internal/scenechunks)/|\.m?ts$' <<<"$files"; then
		echo "bundles ."
	fi
}

# run_step kind module packages...; the output goes to stdout.
run_step() {
	local kind=$1 module=$2 pkg
	shift 2
	case $kind in
	build) (cd "$tree" && go build ./...) 2>&1 ;;
	unsupported) echo "a folder with a go.mod has a space in its name; rename it"; return 1 ;;
	bundles) (cd "$tree" && go run -tags 'grammar_subset grammar_subset_typescript' ./cmd/buildbootstrap) 2>&1 ;;
	vet)
		local here=()
		# On the parent some folders may not exist yet.
		for pkg in "$@"; do
			if [ "$pkg" = ./... ] || [ -d "$tree/$module/$pkg" ]; then here+=("$pkg"); fi
		done
		[ ${#here[@]} -eq 0 ] || (cd "$tree/$module" && go vet "${here[@]}") 2>&1
		;;
	esac
}

# findings drops line numbers, so that moved code does not look like a new error.
findings() { sed -e "s|$tree|.|g" -e 's/:[0-9][0-9]*:[0-9][0-9]*:/:/' -e 's/:[0-9][0-9]*:/:/' | sort; }

step_name() {
	case $1 in
	build) echo "go build ./..." ;;
	unsupported) echo "the module folder check" ;;
	bundles) echo "the browser bundle build (make build-bootstrap)" ;;
	vet)
		local kind=$1 module=$2
		shift 2
		local pkgs="${*#./}"
		if [ "$module" = . ]; then echo "go vet $pkgs"; else echo "go vet in $module ($pkgs)"; fi
		;;
	esac
}

old=no
for commit in $commits; do
	echo "check-commits-build: $(describe "$commit")"
	unpack "$commit"
	steps=$(plan "$commit")
	while IFS= read -r step; do
		read -ra words <<<"$step"
		if run_step "${words[@]}" >"$work/out"; then
			clean <"$work/out"
			continue
		fi
		# Blame the commit only for what its parent does not already report.
		findings <"$work/out" >"$work/new"
		parents=$(git -C "$repo" rev-parse "$commit^@")
		# A folder the check cannot read is never excused: nothing under it was checked.
		[ "${words[0]}" != unsupported ] || parents=""
		for parent in $parents; do
			case $skipped in *"$parent"*) parent=$(git -C "$repo" merge-base "$base" "$head") ;; esac
			unpack "$parent"
			run_step "${words[@]}" >"$work/parent" ||
				{ comm -23 "$work/new" <(findings <"$work/parent") >"$work/left"; mv "$work/left" "$work/new"; }
		done
		unpack "$commit"
		new=yes
		[ -s "$work/new" ] || new=no
		clean <"$work/out" >&2
		if [ "$new" = no ]; then
			old=yes
			echo "check-commits-build: $(step_name "${words[@]}" | clean) already fails this way before this commit, so it is not counted against it"
			continue
		fi
		echo "check-commits-build: commit $(describe "$commit") does not pass: $(step_name "${words[@]}" | clean)" >&2
		echo "Fix that commit itself (git rebase -i $base), not only a later one, then push again." >&2
		exit 1
	done <<<"$steps"
done
if [ "$old" = yes ]; then
	echo "check-commits-build: checked $checked commit(s); none adds a build or go vet failure"
else
	echo "check-commits-build: all $checked commit(s) build on this system and pass go vet"
fi
