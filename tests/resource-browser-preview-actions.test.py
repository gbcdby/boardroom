import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from resource_browser_preview_actions import (
    BASE, ActionsResponse, PRODUCER_NAME, REPOSITORY_ID, WORKFLOW_PATH, verify_producer_actions_receipt,
)
SHA, DIGEST = "a"*40, "b"*64


class ActionsReceiptContracts(unittest.TestCase):
    def setUp(self):
        repo = {"id": REPOSITORY_ID}
        self.results = [
            ("/actions/runs/10", dict(id=10, run_attempt=2, event="workflow_dispatch",
              path=WORKFLOW_PATH+"@main", head_sha=SHA, head_branch="main",
              repository=repo, head_repository=repo, status="in_progress", conclusion=None)),
            ("/actions/runs/10/attempts/1/jobs?per_page=100",
             dict(total_count=1, jobs=[dict(id=23, run_id=10, head_sha=SHA, status="completed",
                                           conclusion="success", name=PRODUCER_NAME)])),
            ("/actions/artifacts/30", dict(id=30, expired=False, digest="sha256:"+DIGEST, size_in_bytes=1024,
               workflow_run=dict(id=10, repository_id=REPOSITORY_ID, head_repository_id=REPOSITORY_ID,
                                 head_branch="main", head_sha=SHA))),
        ]
        self.calls = []
        self.link = None

    def get(self, url, limit):
        idx = len(self.calls)
        self.calls.append(url)
        path, value = self.results[idx]
        self.assertEqual(url, BASE + path)
        return ActionsResponse(url, 200, json.dumps(value).encode(), self.link if idx == 1 else None)

    def check(self, **overrides):
        self.calls.clear()
        fields = dict(run_id=10, current_attempt=2, controller_sha=SHA, needs_result="success",
                      producer_attempt=1, artifact_id=30, uploader_digest=DIGEST)
        return verify_producer_actions_receipt(self.get, **(fields | overrides))

    def test_earlier_real_success_and_exact_artifact_id(self):
        self.assertEqual(self.check(), dict(run_id=10, attempt=1, job_id=23, artifact_id=30,
                                           sha256=DIGEST, conclusion="success"))
        self.assertEqual(len(self.calls), 3)

    def test_bad_native_inputs_stop_before_network(self):
        for changes in (dict(needs_result="skipped"), dict(producer_attempt=3),
                        dict(artifact_id=True), dict(uploader_digest="not digest")):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.check(**changes)
            self.assertEqual(self.calls, [])

    def test_wrong_run_job_or_artifact_fail(self):
        run, jobs, artifact = [entry[1] for entry in self.results]
        cases = [(run, "run_attempt", 1), (run, "head_branch", "other"),
                 (jobs["jobs"][0], "name", "wrong"), (jobs["jobs"][0], "conclusion", "skipped"),
                 (jobs["jobs"][0], "head_sha", "c"*40), (artifact, "id", 33),
                 (artifact, "expired", True), (artifact, "digest", "sha256:"+"c"*64),
                 (artifact["workflow_run"], "id", 11)]
        for obj, key, wrong in cases:
            original = obj[key]
            try:
                obj[key] = wrong
                with self.subTest(key=key), self.assertRaises(ValueError):
                    self.check()
            finally:
                obj[key] = original

    def test_job_page_must_prove_exhaustive_exact_name(self):
        jobs = self.results[1][1]
        self.link = '<https://api.github.com/page>; rel="next"'
        with self.assertRaisesRegex(ValueError, "pagination"):
            self.check()
        self.link = None
        jobs["total_count"] = 2
        with self.assertRaisesRegex(ValueError, "incomplete"):
            self.check()
        jobs["jobs"].append(dict(jobs["jobs"][0], id=24))
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            self.check()


if __name__ == "__main__":
    unittest.main(verbosity=2)
