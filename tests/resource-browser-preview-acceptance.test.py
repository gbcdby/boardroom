import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import resource_browser_preview_acceptance as target
from resource_browser_preview_actions import ActionsResponse, BASE
from resource_browser_preview_reports import EXPECTED_FILES

CTRL = {"commit": "a"*40, "tree": "b"*40}
CANDIDATE = {"commit": "c"*40, "tree": "d"*40}
REPORT = {"id": 41, "digest": "e"*64}
RECEIPT = {"id":42,"digest":"f"*64}


class AcceptanceContracts(unittest.TestCase):
    def setUp(self):
        self.attempt = 2
        self.refreshes = 0
        self.approved = CANDIDATE.copy()
        self.outcomes = dict.fromkeys(target.REQUIRED_STEPS, "success")
        repo = {"id":target.REPOSITORY_ID}
        origin = dict(id=9, repository_id=target.REPOSITORY_ID, head_repository_id=target.REPOSITORY_ID,
                      head_branch="main", head_sha=CTRL["commit"])
        self.job = dict(name=target.CONSUMER_NAME, id=80, run_id=9, run_attempt=2,
                        head_sha=CTRL["commit"], status="completed", conclusion="success",
                        steps=[dict(name=name, number=i+1, status="completed", conclusion="success")
                               for i,name in enumerate(target.JOB_STEPS)])
        self.response = {
            "/actions/runs/9":dict(id=9, run_attempt=2, event="workflow_dispatch",
                path=target.WORKFLOW_PATH, head_sha=CTRL["commit"], head_branch="main", repository=repo, head_repository=repo),
            "/actions/runs/9/attempts/2/jobs?per_page=100":dict(total_count=1, jobs=[self.job]),
            **{"/actions/artifacts/"+str(a["id"]):dict(id=a["id"], digest="sha256:"+a["digest"],
                size_in_bytes=500, expired=False, workflow_run=origin) for a in (REPORT, RECEIPT)},
        }

    def refresh(self, _env, _root):
        self.refreshes += 1
        return dict(status="producer_metadata_only", run_id=9, attempt=self.attempt, controller=CTRL,
                    admission={"candidate_id":"preview", "candidate":self.approved},
                    producer=dict(run_id=9, attempt=1, artifact_id=40, sha256="0"*64))

    def write(self, outcomes=None):
        return target.create_positive_receipt({"GITHUB_WORKSPACE":"/tmp"}, Path("/tmp"),
            outcomes=self.outcomes if outcomes is None else outcomes, report_upload=REPORT,
            refresh=self.refresh, measure=lambda _: CANDIDATE, reports=lambda *_: dict.fromkeys(EXPECTED_FILES,"a"*64))

    def get(self, url, limit):
        raw = json.dumps(self.response[url.removeprefix(BASE)]).encode()
        self.assertLessEqual(len(raw),limit)
        return ActionsResponse(url,200,raw)

    def aggregate(self, doc):
        return target.aggregate_positive_receipt({}, Path("/tmp"),
            (json.dumps(doc, ensure_ascii=False, sort_keys=True)+"\n").encode(),
            report_upload=REPORT, receipt_upload=RECEIPT, get=self.get, refresh=self.refresh)

    def test_all_native_steps_from_current_attempt(self):
        doc = self.write()
        outcome = self.aggregate(doc)
        self.assertEqual(len(target.CASE_STEPS), 11)
        self.assertEqual(outcome["consumer_job_id"], 80)
        self.assertEqual(outcome["attempt"], 2)
        self.assertEqual(self.refreshes, 2)

    def test_missing_skipped_or_reordered_fail(self):
        k = target.CASE_STEPS[0]
        with self.assertRaises(ValueError):
            self.write(self.outcomes | {k:"skipped"})
        corrupt = self.outcomes.copy()
        corrupt.pop(k)
        with self.assertRaises(ValueError):
            self.write(corrupt)
        doc = self.write()
        steps = self.job["steps"]
        steps[6], steps[7] = steps[7], steps[6]
        with self.assertRaisesRegex(ValueError,"reordered"):
            self.aggregate(doc)

    def test_retry_and_wrong_candidate_denied_after_fresh_check(self):
        doc = self.write()
        self.attempt = 3
        with self.assertRaisesRegex(ValueError,"current approval"):
            self.aggregate(doc)
        self.attempt = 2
        self.approved = CTRL
        with self.assertRaisesRegex(ValueError,"current approval"):
            self.aggregate(doc)

    def test_literal_job_and_report_identity(self):
        doc = self.write()
        self.job["conclusion"] = "skipped"
        with self.assertRaisesRegex(ValueError,"not successful"):
            self.aggregate(doc)
        self.job["conclusion"] = "success"
        receipt = self.job["steps"][-1]
        receipt["conclusion"] = "skipped"
        with self.assertRaisesRegex(ValueError, "skipped"):
            self.aggregate(doc)
        receipt["conclusion"] = "success"
        self.response["/actions/artifacts/41"]["digest"] = "sha256:"+"0"*64
        with self.assertRaisesRegex(ValueError,"upload metadata"):
            self.aggregate(doc)


if __name__ == "__main__":
    unittest.main(verbosity=2)
