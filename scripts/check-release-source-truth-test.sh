#!/usr/bin/env sh
set -eu

script_dir="$(CDPATH= cd "$(dirname "$0")" && pwd)"
checker="${script_dir}/check-release-source-truth.sh"
tmp_dir="$(mktemp -d)"
cleanup() { rm -rf "$tmp_dir"; }
trap cleanup EXIT INT TERM

make_root() {
	# $1 = changelog heading line
	root="$tmp_dir/root-$2"
	mkdir -p "$root/internal/version"
	printf 'module m31labs.dev/gosx\n' >"$root/go.mod"
	printf 'const Current = "v1.2.3"\nconst Number = "1.2.3"\n' >"$root/internal/version/version.go"
	printf '# Gosx\nCurrent release is **v1.2.3**\nInstall: go install m31labs.dev/gosx/cmd/gosx@v1.2.3\n' >"$root/README.md"
	printf '# Changelog\n\n%s\n\nbody\n' "$1" >"$root/CHANGELOG.md"
	printf '%s' "$root"
}

# A heading whose version only matches if regex dots act as wildcards
# (v1x2x3 for tag v1.2.3) must fail the literal comparison.
bad_root="$(make_root '## v1x2x3' bad)"
if "$checker" --root "$bad_root" --tag v1.2.3 >"$tmp_dir/bad.out" 2>&1; then
	echo "check-release-source-truth-test: v1x2x3 heading wrongly satisfied v1.2.3" >&2
	cat "$tmp_dir/bad.out" >&2
	exit 1
fi

# Bracketed and bare exact headings must pass.
good_root="$(make_root '## [v1.2.3]' good)"
"$checker" --root "$good_root" --tag v1.2.3 >/dev/null
bare_root="$(make_root '## v1.2.3' bare)"
"$checker" --root "$bare_root" --tag v1.2.3 >/dev/null

echo "check-release-source-truth-test: ok"
