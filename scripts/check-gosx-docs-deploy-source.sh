#!/usr/bin/env sh
set -eu

usage() {
	echo "usage: check-gosx-docs-deploy-source.sh [--root DIR] [--remote REMOTE] [--branch BRANCH] [--release-tag vX.Y.Z] [--expected-revision SHA] [--allow-fetch 0|1]" >&2
}

repo_root="."
remote_name="${GOSX_DOCS_DEPLOY_REMOTE:-origin}"
default_branch="${GOSX_DOCS_DEPLOY_BRANCH:-main}"
expected_revision="${GOSX_DOCS_DEPLOY_EXPECT_REVISION:-}"
allow_fetch="${GOSX_DOCS_DEPLOY_ALLOW_FETCH:-1}"
release_tag=""
curl_cmd="${CURL:-curl}"

while [ "$#" -gt 0 ]; do
	case "$1" in
		--root)
			if [ "$#" -lt 2 ]; then usage; exit 2; fi
			repo_root="$2"
			shift 2
			;;
		--remote)
			if [ "$#" -lt 2 ]; then usage; exit 2; fi
			remote_name="$2"
			shift 2
			;;
		--branch)
			if [ "$#" -lt 2 ]; then usage; exit 2; fi
			default_branch="$2"
			shift 2
			;;
		--release-tag)
			if [ "$#" -lt 2 ] || [ -z "$2" ]; then usage; exit 2; fi
			release_tag="$2"
			shift 2
			;;
		--expected-revision)
			if [ "$#" -lt 2 ]; then usage; exit 2; fi
			expected_revision="$2"
			shift 2
			;;
		--allow-fetch)
			if [ "$#" -lt 2 ]; then usage; exit 2; fi
			allow_fetch="$2"
			shift 2
			;;
		-h|--help)
			usage
			exit 0
			;;
		*)
			usage
			echo "gosx docs deploy source: unexpected argument: $1" >&2
			exit 2
			;;
	esac
done

reject_control() {
	label="$1"
	value="$2"
	case "$value" in
		*'
'*)
			echo "gosx docs deploy source: ${label} must not contain a newline" >&2
			exit 1
			;;
	esac
	cr="$(printf '\r')"
	case "$value" in
		*"$cr"*)
			echo "gosx docs deploy source: ${label} must not contain a carriage return" >&2
			exit 1
			;;
	esac
}

for pair in "root:$repo_root" "remote:$remote_name" "branch:$default_branch"; do
	label="${pair%%:*}"
	value="${pair#*:}"
	if [ -z "$value" ]; then
		echo "gosx docs deploy source: ${label} is required" >&2
		exit 1
	fi
	reject_control "$label" "$value"
done
case "$remote_name" in
	-*)
		echo "gosx docs deploy source: remote must not be option-like" >&2
		exit 1
		;;
esac
case "$default_branch" in
	-*|*..*|*//*|/*|*/)
		echo "gosx docs deploy source: branch must be a simple branch name" >&2
		exit 1
		;;
esac

case "$allow_fetch" in
	0|1) ;;
	*)
		echo "gosx docs deploy source: --allow-fetch must be 0 or 1" >&2
		exit 2
		;;
esac

if [ -n "$release_tag" ]; then
	reject_control "release tag" "$release_tag"
	if ! printf '%s\n' "$release_tag" | grep -Eq '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'; then
		echo "gosx docs deploy source: release tag must look like v1.2.3, got ${release_tag}" >&2
		exit 1
	fi
	if [ "$allow_fetch" -ne 1 ]; then
		echo "gosx docs deploy source: a release tag must be checked against the remote; --allow-fetch 0 does not apply" >&2
		exit 1
	fi
	for command_name in "$curl_cmd" jq; do
		if ! command -v "$command_name" >/dev/null 2>&1; then
			echo "gosx docs deploy source: required command is unavailable: ${command_name}" >&2
			exit 1
		fi
	done
fi

if [ -n "$expected_revision" ]; then
	reject_control "expected revision" "$expected_revision"
	case "$expected_revision" in
		????????????????????????????????????????) ;;
		*)
			echo "gosx docs deploy source: expected revision must be a full 40-hex commit SHA" >&2
			exit 1
			;;
	esac
	case "$expected_revision" in
		*[!0123456789abcdefABCDEF]*)
			echo "gosx docs deploy source: expected revision must be a full 40-hex commit SHA" >&2
			exit 1
			;;
	esac
fi

if ! git -C "$repo_root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
	echo "gosx docs deploy source: root is not a git worktree: ${repo_root}" >&2
	exit 1
fi

worktree_changes="$(git -C "$repo_root" status --porcelain --untracked-files=normal -- . ':(exclude)examples/gosx-docs/dist')"
if [ -n "$worktree_changes" ]; then
	echo "gosx docs deploy source: refusing a dirty worktree outside examples/gosx-docs/dist" >&2
	printf '%s\n' "$worktree_changes" >&2
	exit 1
fi

current_branch="$(git -C "$repo_root" symbolic-ref -q --short HEAD || true)"
# A release is deployed from its tag, so the branch name does not matter there.
if [ -z "$release_tag" ] && [ "$current_branch" != "$default_branch" ]; then
	echo "gosx docs deploy source: deployment must run from branch ${default_branch}, got ${current_branch:-detached HEAD}" >&2
	exit 1
fi

remote_ref="refs/remotes/${remote_name}/${default_branch}"
if [ "$allow_fetch" -eq 1 ]; then
	if ! git -C "$repo_root" fetch --no-tags "$remote_name" "+refs/heads/${default_branch}:${remote_ref}"; then
		echo "gosx docs deploy source: could not fetch ${remote_name}/${default_branch}" >&2
		echo "gosx docs deploy source: deployment source must be checked against a fresh default-branch ref" >&2
		exit 1
	fi
fi

head_commit="$(git -C "$repo_root" rev-parse -q --verify HEAD^{commit} || true)"
remote_commit="$(git -C "$repo_root" rev-parse -q --verify "${remote_ref}^{commit}" || true)"
if [ -z "$head_commit" ] || [ -z "$remote_commit" ]; then
	echo "gosx docs deploy source: could not resolve HEAD or ${remote_ref}" >&2
	exit 1
fi

# Accept the checkout of a release only while all of this holds: the remote has
# the tag, the tag names exactly this commit, main contains the commit, and
# GitHub shows a published release for the tag. A local tag is never read, so
# one that exists only here, or that the remote has moved, does not count.
check_release_tag() {
	tag_ref="refs/tags/${release_tag}"
	if ! tag_lines="$(git -C "$repo_root" ls-remote "$remote_name" "$tag_ref" "${tag_ref}^{}")"; then
		echo "gosx docs deploy source: could not read tag ${release_tag} from ${remote_name}" >&2
		exit 1
	fi
	# An annotated tag has a second line that names the commit behind it.
	tag_commit="$(printf '%s\n' "$tag_lines" | awk -v ref="$tag_ref" '
		$2 == ref { commit = $1 }
		$2 == ref "^{}" { peeled = $1 }
		END { print (peeled != "" ? peeled : commit) }')"
	if [ -z "$tag_commit" ]; then
		echo "gosx docs deploy source: ${remote_name} has no tag ${release_tag}" >&2
		exit 1
	fi
	if [ "$head_commit" != "$tag_commit" ]; then
		echo "gosx docs deploy source: HEAD ${head_commit} must equal ${remote_name} tag ${release_tag} ${tag_commit}" >&2
		exit 1
	fi
	if ! git -C "$repo_root" merge-base --is-ancestor "$head_commit" "$remote_commit"; then
		echo "gosx docs deploy source: tag ${release_tag} is not contained in ${remote_name}/${default_branch}" >&2
		exit 1
	fi

	remote_url="$(git -C "$repo_root" config --get "remote.${remote_name}.url" || true)"
	repository="$(printf '%s\n' "$remote_url" | sed -nE 's#^(https://github\.com/|git@github\.com:|ssh://git@github\.com/)([A-Za-z0-9_-][A-Za-z0-9._-]*/[A-Za-z0-9_-][A-Za-z0-9._-]*)$#\2#p')"
	repository="${repository%.git}"
	if [ -z "$repository" ]; then
		echo "gosx docs deploy source: ${remote_name} must be a GitHub repository to check the release of ${release_tag}" >&2
		exit 1
	fi
	# Without a sign-in, GitHub answers only for published releases. The fields
	# are checked too, so a draft is refused in any case.
	if ! release_json="$("$curl_cmd" --fail --silent --show-error --connect-timeout 10 --max-time 30 \
		--header 'Accept: application/vnd.github+json' \
		"https://api.github.com/repos/${repository}/releases/tags/${release_tag}")"; then
		echo "gosx docs deploy source: GitHub shows no published release for ${release_tag}" >&2
		exit 1
	fi
	# The answer is compared, because jq 1.6 with -e accepts an empty input.
	release_state="$(printf '%s\n' "$release_json" | jq -r --arg tag "$release_tag" \
		'.tag_name == $tag and .draft == false and .prerelease == false and (.published_at | type == "string" and length > 0)' 2>/dev/null || true)"
	if [ "$release_state" != "true" ]; then
		echo "gosx docs deploy source: the release for ${release_tag} is not published, or it is a prerelease" >&2
		exit 1
	fi
}

if [ -n "$release_tag" ]; then
	check_release_tag
elif [ "$head_commit" != "$remote_commit" ]; then
	echo "gosx docs deploy source: HEAD ${head_commit} must equal fresh ${remote_name}/${default_branch} ${remote_commit}" >&2
	exit 1
fi

if [ -n "$expected_revision" ] && [ "$expected_revision" != "$head_commit" ]; then
	echo "gosx docs deploy source: HEAD ${head_commit} does not match expected revision ${expected_revision}" >&2
	exit 1
fi

printf 'revision=%s\n' "$head_commit"
