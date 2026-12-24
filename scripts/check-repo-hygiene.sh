#!/usr/bin/env sh
set -eu

usage() {
	echo "usage: check-repo-hygiene.sh [--root DIR] [--base REF]" >&2
}

script_dir="$(CDPATH= cd "$(dirname "$0")" && pwd)"
repo_root="."
base="${HYGIENE_BASE:-}"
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
		--base)
			if [ "$#" -lt 2 ]; then
				usage
				exit 2
			fi
			base="$2"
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

# Paths and allowlist lines are untrusted: keep the CI runner from reading them
# as commands.
clean() {
	printf '%s\n' "$*" | tr '\r' ' ' | sed -e 's/##\[/## [/g' -e 's/::/: :/g'
}

fail() {
	printf 'check-repo-hygiene: %s\n' "$(clean "$*")" >&2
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
	/tmp/ \
	'/examples/*/dist/'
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
	tmp/future.bin \
	examples/gosx-docs/dist/run.sh
do
	assert_ignored_effective "$path"
done

assert_tracked_mode "examples/gosx-docs/app/demos/beacon/beach.go" 100644
assert_tracked_mode "examples/gosx-docs/app/demos/beacon/beach_baked_test.go" 100644
assert_tracked_mode "editor/intelligenceassets/assets/gotreesitter.wasm" 100644

assert_tracked_mode "editor/intelligenceassets/assets/go.bin" 100644
assert_tracked_mode "editor/intelligenceassets/assets/wasm_exec.js" 100644

# Plans, specs, status reports and evidence stay out of the repository, and so
# do files over 1 MB and new top-level names nobody asked for. A line on the
# allowlist, with its reason, is exempt.
allowlist_name=scripts/repo-hygiene-allowlist.txt
allowlist="$repo_root/$allowlist_name"

# entry_of prints what an allowlist line allows: the text before " #".
entry_of() {
	printf '%s\n' "$1" | sed -e 's/[[:space:]][[:space:]]*#.*$//' -e 's/[[:space:]]*$//'
}

# missing reports a line whose file git does not track. A new file that only
# needs adding keeps its line.
missing() {
	if [ -n "$(git -C "$repo_root" ls-files --others --exclude-standard -- ":(top,literal)$1")" ]; then
		fail "$allowlist_name: $1 is not in git yet; run git add '$1'"
	elif [ -n "$(git -C "$repo_root" ls-files --others -- ":(top,literal)$1")" ]; then
		fail "$allowlist_name: .gitignore leaves out $1; run git add -f '$1', or remove the line"
	else
		fail "$allowlist_name: $2; remove the line"
	fi
}

base_entries=""
if [ -n "$base" ]; then
	if ! git -C "$repo_root" rev-parse --verify --quiet "$base^{commit}" >/dev/null; then
		echo "check-repo-hygiene: base commit not found; fetch it first" >&2
		exit 2
	fi
	if git -C "$repo_root" cat-file -e "$base:$allowlist_name" 2>/dev/null; then
		base_entries="$(git -C "$repo_root" show "$base:$allowlist_name" | sed -e 's/[[:space:]][[:space:]]*#.*$//' -e 's/[[:space:]]*$//')"
	else
		printf '%s\n' "::warning::check-repo-hygiene: $allowlist_name is new, so review every line of it"
		base=""
	fi
fi

allowed=""
tops=""
if [ -f "$allowlist" ]; then
	while IFS= read -r line || [ -n "$line" ]; do
		case "$line" in ''|'#'*) continue ;; esac
		entry="$(entry_of "$line")"
		reason="${line#"$entry"}"
		words="$(printf '%s\n' "${reason#*#}" | wc -w)"
		case "$reason" in
			*'#'*) ;;
			*) words=0 ;;
		esac
		if [ "$words" -lt 3 ]; then
			fail "$allowlist_name: give a reason of at least 3 words: $entry  # why it must be here"
		fi
		if [ -n "$base" ] && ! printf '%s\n' "$base_entries" | grep -Fx -- "$entry" >/dev/null; then
			printf '%s\n' "::warning::check-repo-hygiene: new allowlist line, for the reviewer: $(clean "$line")"
		fi
		case "$entry" in
			"top: "*)
				name="${entry#top: }"
				if [ -z "$(git -C "$repo_root" ls-files -- ":(top,literal)$name")" ]; then
					missing "$name" "there is nothing named $name at the top"
				fi
				tops="$tops$name
"
				;;
			*)
				if [ -z "$(git -C "$repo_root" ls-files -- ":(top,literal)$entry")" ]; then
					missing "$entry" "no tracked file $entry"
				fi
				allowed="$allowed$entry
"
				;;
		esac
	done <"$allowlist"
fi

# Root Go files are not listed: a new one is ordinary code.
if ! tracked="$(git -C "$repo_root" -c core.quotePath=false ls-files --format='%(objectsize)%x09%(path)' -- ':(top)')"; then
	echo "check-repo-hygiene: git cannot list the files; it needs version 2.38 or newer" >&2
	exit 2
fi
findings="$(printf '%s\n' "$tracked" |
	ALLOWED="$allowed" TOPS="$tops" awk -F '\t' '
	BEGIN {
		n = split(ENVIRON["ALLOWED"], list, "\n"); for (i = 1; i <= n; i++) ok[list[i]] = 1
		n = split(ENVIRON["TOPS"], list, "\n"); for (i = 1; i <= n; i++) known[list[i]] = 1
	}
	function folder(p) { if (!sub(/\/[^\/]*$/, "", p)) p = "."; return p }
	{
		size[NR] = $1; paths[NR] = $2
		if ($2 ~ /\.go$/) gofolder[folder($2)] = 1
	}
	END {
		way_out = " Put it in the pull request text or a release, not in the repository. If the project needs this file here, add \047"
		for (i = 1; i <= NR; i++) {
			path = paths[i]; lower = tolower(path)
			top = path; nested = sub(/\/.*/, "", top)
			if (!(top in known) && !(top in seen) && (nested || top !~ /\.go$/)) {
				seen[top] = 1
				print top ": new at the top of the repository. Put reports, notes and evidence in the pull request text and code in an existing folder. If it must be here, add \047top: " top "  # why it must be here\047 to scripts/repo-hygiene-allowlist.txt."
			}
			if (path in ok) continue
			if (size[i] + 0 > 1000000)
				print path ": " size[i] " bytes is over the 1000000-byte limit. Attach it to a release, or add \047" path "  # why it must be here\047 to scripts/repo-hygiene-allowlist.txt."
			if (lower ~ /(^|\/)testdata\//) continue
			name = lower; sub(/.*\//, "", name)
			why = ""
			# Words such as plans and reports also name product features, so the
			# folder rule covers only documents and evidence outside apps and code.
			if (lower ~ /(^|\/)([^\/]*[-_.])?(evidence|artifacts|screenshots|results|plans|specs|reports|research|handoffs|roadmaps|superpowers)([-_.][^\/]*)?\// &&
				name ~ /\.(md|mdx|txt|html|pdf|docx|json|jsonl|csv|log|png|jpe?g|gif|webp|svg)$/ &&
				lower !~ /(^|\/)(app|public)\// && !(folder(path) in gofolder))
				why = "is in a folder for plans, reports or evidence"
			else if (name ~ /(^|[-_.])(plan|spec|roadmap|status|report|handoff|research|evidence|receipt|postmortem)s?\.(md|mdx|txt|pdf|docx)$/ &&
				# A guide in docs/ may be about a status, plan or report feature.
				!(lower ~ /^docs\/[^\/]*\.md$/ && name ~ /(status|plan|report)s?\.md$/ && name !~ /^(status|plan|report)s?\.md$/))
				why = "is named like a plan, spec or status report"
			else if (lower !~ /(^|\/)(app|public)\// && (name ~ /(^|[-_.])(handoff|notes|summary|findings|wave[0-9]+)s?([-_.].*)?\.(md|mdx|txt|html|pdf|docx)$/ || name ~ /^(plan|roadmap|status|report)\.html$/))
				why = "is named like notes or a report"
			else if (name ~ /\.(csv|log|pdf|docx|jsonl)$/ && lower !~ /(^|\/)(app|public)\//)
				why = "is raw evidence"
			else if (lower ~ /^(docs\/.*|[^\/]*)$/ && name ~ /20[0-9][0-9]-?[01][0-9]-?[0-3][0-9].*\.(md|json|txt|pdf)$/)
				why = "is a dated report"
			else if (lower ~ /^docs\/.*\.(log|csv|jsonl|pprof|patch|tar|gz|tgz|zip|zst)$/)
				why = "is raw evidence, not a user guide"
			if (why == "") continue
			# The docs folder has a name test of its own, which no line here changes.
			if (lower ~ /^docs\//)
				print path ": " why ". docs/ holds only user guides: if this is one, rename it, for example docs/openapi.md. Anything else goes in the pull request text."
			else
				print path ": " why "." way_out path "  # why it must be here\047 to scripts/repo-hygiene-allowlist.txt."
		}
	}')"
if [ -n "$findings" ]; then
	while IFS= read -r finding; do
		fail "$finding"
	done <<EOF
$findings
EOF
fi

manifest_status=0
manifest="$("${GO:-go}" run "$script_dir/check-repo-hygiene-manifest.go" --root "$repo_root" 2>&1)" || manifest_status=$?
clean "$manifest" >&2
if [ "$manifest_status" -ne 0 ]; then
	fail "generated bootstrap manifest/artifact check failed"
fi

if [ "$failures" -ne 0 ]; then
	exit 1
fi

echo "check-repo-hygiene: repository hygiene checks passed"
