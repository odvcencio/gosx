#!/usr/bin/env python3
"""Keep one GitHub issue for the nightly run on main.

  a job failed or was cancelled  open the issue, or update its body and add a
                                 comment with the job names and the run link
  every job passed               comment on the open issue and close it
  anything else                  change nothing (a skipped job proves nothing)

The job results come from the workflow's `needs` context, so the script reads
no run through the API. A timed-out job reports "cancelled", which counts as a
failure; a run that someone cancels never starts this script.
"""
import argparse
import json
import subprocess
import sys

TITLE = "nightly: checks failed on main"
FAILED = {"failure", "cancelled"}


def gh(args, body=None):
    return subprocess.run(["gh", *args], input=body, text=True, check=True, capture_output=True).stdout


def verdict(needs):
    """Return ("failure", names), ("success", []) or ("unknown", [])."""
    results = {name: job.get("result") for name, job in needs.items()}
    failed = sorted(name for name, result in results.items() if result in FAILED)
    if failed:
        return "failure", failed
    if results and all(result == "success" for result in results.values()):
        return "success", []
    return "unknown", []


def open_issue(run, repo):
    out = run(["issue", "list", "--repo", repo, "--state", "open", "--search",
               f'in:title "{TITLE}"', "--limit", "50", "--json", "number,title"])
    return next((i["number"] for i in json.loads(out or "[]") if i["title"] == TITLE), None)


def body_for(failed, run_url, sha):
    names = "\n".join(f"- `{name}`" for name in failed)
    return (
        "The nightly run on `main` failed. It holds the checks that are too slow for a pull request.\n\n"
        f"- Run: {run_url}\n- Commit: {sha}\n\nFailed jobs ({len(failed)}):\n\n{names}\n\n"
        "The next night that passes closes this issue. To run it by hand: "
        "`gh workflow run nightly.yml --ref main -f report=true`.\n"
    )


def sync(run, repo, needs, run_url, sha):
    result, failed = verdict(needs)
    if result == "unknown":
        print("no job failed and not every job passed: no change")
        return
    number = open_issue(run, repo)
    if result == "success":
        if number is None:
            print("every job passed; no open issue")
            return
        print(f"every job passed: close #{number}")
        run(["issue", "comment", str(number), "--repo", repo, "--body-file", "-"],
            f"The nightly run passed: {run_url} (commit {sha}). Closing.")
        run(["issue", "close", str(number), "--repo", repo, "--reason", "completed"])
        return
    body = body_for(failed, run_url, sha)
    if number is None:
        print(f"{len(failed)} jobs failed: open the issue")
        run(["issue", "create", "--repo", repo, "--title", TITLE, "--body-file", "-"], body)
        return
    print(f"{len(failed)} jobs failed: update #{number}")
    run(["issue", "edit", str(number), "--repo", repo, "--body-file", "-"], body)
    run(["issue", "comment", str(number), "--repo", repo, "--body-file", "-"],
        f"Failed again: {run_url} (commit {sha}). Failed jobs: " + ", ".join(f"`{n}`" for n in failed))


def main(argv=None, run=gh):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--repo", required=True)
    p.add_argument("--sha", required=True)
    p.add_argument("--run-url", required=True)
    p.add_argument("--needs-json", required=True, help="the workflow's needs context")
    a = p.parse_args(argv)
    try:
        sync(run, a.repo, json.loads(a.needs_json), a.run_url, a.sha)
    except (subprocess.CalledProcessError, OSError, ValueError, KeyError) as e:
        print(f"nightly issue sync failed: {(getattr(e, 'stderr', None) or str(e)).strip()}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
