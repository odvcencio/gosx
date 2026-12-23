import json
import subprocess
import unittest

import ci_nightly_issue as nightly


class FakeGH:
    def __init__(self, issues=()):
        self.issues = list(issues)
        self.calls = []

    def __call__(self, args, body=None):
        if args[1] == "list":
            return json.dumps(self.issues)
        self.calls.append((args[1], body))
        return ""


def run(fake, **results):
    needs = {name.replace("_", "-"): {"result": result} for name, result in results.items()}
    return nightly.main(["--repo", "o/r", "--sha", "abc", "--run-url", "https://run",
                         "--needs-json", json.dumps(needs)], run=fake)


OPEN = [{"number": 7, "title": nightly.TITLE}]


class NightlyIssueTest(unittest.TestCase):
    def test_first_failure_opens_one_issue(self):
        fake = FakeGH()
        self.assertEqual(run(fake, race="failure", fuzz="success"), 0)
        self.assertEqual([verb for verb, _ in fake.calls], ["create"])
        self.assertIn("`race`", fake.calls[0][1])
        self.assertNotIn("`fuzz`", fake.calls[0][1])

    def test_later_failure_adds_to_the_open_issue(self):
        fake = FakeGH(OPEN)
        run(fake, bench="cancelled")
        self.assertEqual([verb for verb, _ in fake.calls], ["edit", "comment"])

    def test_passing_night_closes_it(self):
        fake = FakeGH(OPEN)
        run(fake, race="success", fuzz="success")
        self.assertEqual([verb for verb, _ in fake.calls], ["comment", "close"])

    def test_passing_night_without_an_issue_does_nothing(self):
        fake = FakeGH()
        run(fake, race="success")
        self.assertEqual(fake.calls, [])

    def test_a_skipped_job_does_not_close(self):
        fake = FakeGH(OPEN)
        run(fake, race="success", fuzz="skipped")
        self.assertEqual(fake.calls, [])

    def test_another_title_is_not_ours(self):
        fake = FakeGH([{"number": 3, "title": nightly.TITLE + " (old)"}])
        run(fake, race="failure")
        self.assertEqual([verb for verb, _ in fake.calls], ["create"])

    def test_a_gh_error_fails_the_job(self):
        def broken(args, body=None):
            raise subprocess.CalledProcessError(1, "gh", stderr="no permission")

        self.assertEqual(run(broken, race="failure"), 1)


if __name__ == "__main__":
    unittest.main()
