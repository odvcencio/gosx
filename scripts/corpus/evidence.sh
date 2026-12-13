#!/usr/bin/env bash
# Bind a corpus receipt to a release commit through a commit status, and check
# the binding. See "Release evidence" in scripts/corpus/README.md.
#
#   evidence.sh digest RECEIPT
#       Print the receipt's digest: sha256 of its canonical JSON (jq -cS).
#   evidence.sh status RECEIPT
#       Print the description to post with the ci/corpus-release status.
#   evidence.sh verify RECEIPT STATUSES_JSON COMMIT TAG MANIFEST
#       STATUSES_JSON is the output of GET /repos/OWNER/REPO/commits/COMMIT/statuses.
#       Exit 0 only when the newest ci/corpus-release status on COMMIT is
#       "success" and carries this receipt's digest, and the receipt is complete
#       evidence for COMMIT and TAG (the Go validator, scripts/corpus/receipt).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONTEXT=ci/corpus-release

digest() { jq -cS . "$1" | sha256sum | cut -d' ' -f1; }

case "${1:-}" in
  digest) digest "${2:?receipt}";;
  status) d="$(digest "${2:?receipt}")"; printf 'receipt sha256=%s\n' "$d";;
  verify)
    receipt="${2:?receipt}"; statuses="${3:?statuses json}"; commit="${4:?commit}"; tag="${5:?tag}"; manifest="${6:?manifest}"
    want="$(digest "$receipt")"
    # The statuses API lists newest first; only the newest status of the context counts.
    latest="$(jq -c --arg c "$CONTEXT" '[.[] | select(.context == $c)][0] // empty' "$statuses")"
    [ -n "$latest" ] || { echo "evidence: no $CONTEXT status on $commit; the release host must post one (README: Release evidence)" >&2; exit 1; }
    state="$(jq -r .state <<<"$latest")"
    [ "$state" = success ] || { echo "evidence: newest $CONTEXT status on $commit is \"$state\", not success" >&2; exit 1; }
    desc="$(jq -r '.description // ""' <<<"$latest")"
    [ "$desc" = "receipt sha256=$want" ] || { echo "evidence: $CONTEXT status says \"$desc\" but the supplied receipt is sha256=$want" >&2; exit 1; }
    cd "$HERE/../.."
    GOWORK=off go run ./scripts/corpus/receipt -receipt "$receipt" -commit "$commit" -tag "$tag" -manifest "$manifest";;
  *) sed -n '2,13p' "${BASH_SOURCE[0]}" >&2; exit 2;;
esac
