#!/usr/bin/env sh
set -eu

usage() {
	echo "usage: check-repo-hygiene.sh [--root DIR]" >&2
}

script_dir="$(CDPATH= cd "$(dirname "$0")" && pwd)"
repo_root="."
while [ "$#" -gt 0 ]; do
	case "$1" in
		--root)
			if [ "$#" -lt 2 ]; then
				usage
				exit 2
			fi
			repo_root="$2"
			shift 2
			;;
		-h|--help)
			usage
			exit 0
			;;
		*)
			usage
			echo "check-repo-hygiene: unexpected argument: $1" >&2
			exit 2
			;;
	esac
done

repo_root="$(git -C "$repo_root" rev-parse --show-toplevel)"

failures=0

fail() {
	echo "check-repo-hygiene: $*" >&2
	failures=$((failures + 1))
}

assert_untracked() {
	path="$1"
	if git -C "$repo_root" ls-files --error-unmatch -- ":(top)$path" >/dev/null 2>&1; then
		fail "generated payload must not be tracked: $path"
	fi
}

assert_tracked_mode() {
	path="$1"
	want="$2"
	entry="$(git -C "$repo_root" ls-files -s -- ":(top)$path")"
	if [ -z "$entry" ]; then
		fail "required tracked file missing: $path"
		return
	fi
	actual="$(printf '%s\n' "$entry" | awk '{print $1}')"
	if [ "$actual" != "$want" ]; then
		fail "$path has mode $actual; want $want"
	fi
}

assert_ignored_rule() {
	rule="$1"
	if ! grep -Fx -- "$rule" "$repo_root/.gitignore" >/dev/null; then
		fail ".gitignore missing exact rule: $rule"
	fi
}

assert_ignored_effective() {
	path="$1"
	if ! git -C "$repo_root" check-ignore --no-index -q -- "$path"; then
		fail "path is not effectively ignored by git check-ignore --no-index: $path"
	fi
}

assert_bootstrap_artifact() {
	path="$1"
	assert_tracked_mode "$path" 100644
}

for path in \
	gosx-docs \
	gosx-docs.exe \
	cmd/buildbootstrap/buildbootstrap \
	cmd/buildbootstrap/buildbootstrap.exe
do
	assert_untracked "$path"
done

tmp_paths="$(git -C "$repo_root" ls-files -- ':(top)tmp/**')"
if [ -n "$tmp_paths" ]; then
	fail "top-level tmp paths must not be tracked: $(printf '%s' "$tmp_paths" | tr '\n' ' ')"
fi

for rule in \
	/gosx-docs \
	/gosx-docs.exe \
	/cmd/buildbootstrap/buildbootstrap \
	/cmd/buildbootstrap/buildbootstrap.exe \
	/tmp/
do
	assert_ignored_rule "$rule"
done

for path in \
	gosx-docs \
	gosx-docs.exe \
	cmd/buildbootstrap/buildbootstrap \
	cmd/buildbootstrap/buildbootstrap.exe \
	tmp/water-verify-desktop.png \
	tmp/water-verify-mobile.png \
	tmp/water-codex-verify.png \
	tmp/future.bin
do
	assert_ignored_effective "$path"
done

assert_tracked_mode "examples/gosx-docs/app/demos/beacon/beach.go" 100644
assert_tracked_mode "examples/gosx-docs/app/demos/beacon/beach_baked_test.go" 100644
assert_tracked_mode "editor/intelligenceassets/assets/gotreesitter.wasm" 100644

assert_tracked_mode "editor/intelligenceassets/assets/go.bin" 100644
assert_tracked_mode "editor/intelligenceassets/assets/wasm_exec.js" 100644

# Plans, specs, status reports and evidence stay out of the repository, and so
# do files over 1 MB. A path on the allowlist, with its reason, is exempt.
allowlist="$repo_root/scripts/repo-hygiene-allowlist.txt"
allowed=""
if [ -f "$allowlist" ]; then
	while IFS= read -r line || [ -n "$line" ]; do
		case "$line" in ''|'#'*) continue ;; esac
		path="${line%%[[:space:]]*}"
		reason="${line#"$path"}"
		case "$reason" in
			*'#'*[a-zA-Z]*) ;;
			*) fail "scripts/repo-hygiene-allowlist.txt: give a reason: $path  # why it must be tracked" ;;
		esac
		if [ -z "$(git -C "$repo_root" ls-files -- ":(top,literal)$path")" ]; then
			fail "scripts/repo-hygiene-allowlist.txt: no tracked file $path; remove the line"
		fi
		allowed="$allowed$path
"
	done <"$allowlist"
fi

findings="$(git -C "$repo_root" -c core.quotePath=false ls-files --format='%(objectsize)%x09%(path)' -- ':(top)' |
	ALLOWED="$allowed" awk -F '\t' '
	BEGIN { n = split(ENVIRON["ALLOWED"], list, "\n"); for (i = 1; i <= n; i++) ok[list[i]] = 1 }
	{
		path = $2; lower = tolower(path)
		if (path in ok) next
		if ($1 + 0 > 1000000)
			print path ": " $1 " bytes is over the 1000000-byte limit. Attach it to a release, or add it to scripts/repo-hygiene-allowlist.txt with a reason."
		if (lower ~ /(^|\/)testdata\//) next
		name = lower; sub(/.*\//, "", name)
		why = ""
		if (lower ~ /(^|\/)(evidence|plans|specs|reports|research|handoffs|roadmaps|superpowers|status-reports)\//)
			why = "is in a folder for plans, reports or evidence"
		else if (name ~ /\.(md|mdx|txt|pdf|docx)$/ && name ~ /(^|[-_.])(plan|spec|roadmap|status|report|handoff|research|evidence|receipt|postmortem)s?[-_.]/)
			why = "is named like a plan, spec or status report"
		else if (lower ~ /^(docs\/.*|[^\/]*)$/ && name ~ /20[0-9][0-9]-?[01][0-9]-?[0-3][0-9].*\.(md|json|txt|pdf)$/)
			why = "is a dated report"
		else if (lower ~ /^docs\/.*\.(log|csv|jsonl|pprof|patch|tar|gz|tgz|zip|zst)$/)
			why = "is raw evidence, not a user guide"
		if (why != "")
			print path ": " why ". Put it in the pull request text or a release, not in the repository."
	}')"
if [ -n "$findings" ]; then
	while IFS= read -r finding; do
		fail "$finding"
	done <<EOF
$findings
EOF
fi

if ! "${GO:-go}" run "$script_dir/check-repo-hygiene-manifest.go" --root "$repo_root"; then
	fail "generated bootstrap manifest/artifact check failed"
fi

if [ "$failures" -ne 0 ]; then
	exit 1
fi

echo "check-repo-hygiene: repository hygiene checks passed"
