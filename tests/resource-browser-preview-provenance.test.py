from copy import deepcopy
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from resource_browser_preview_provenance import REPOSITORY_ID, MAX_ID, verify_browser_preview


class PreviewProvenanceContracts(unittest.TestCase):
    def setUp(self):
        controller = {"commit": "a" * 40, "tree": "b" * 40}
        candidate = {"commit": "c" * 40, "tree": "d" * 40}
        self.ctrl = dict(repository_id=REPOSITORY_ID, ref="refs/heads/main",
                         platform_sha=controller["commit"], checkout=controller, run_id=12, attempt=2)
        self.candidate = dict(repository_id=REPOSITORY_ID, checkout=candidate)
        self.registry = {"candidate": deepcopy(self.candidate)}
        common = dict(controller=controller, candidate=candidate, run_id=12, attempt=2,
                      artifact_id=234, sha256="e" * 64)
        self.producer = dict(deepcopy(common), conclusion="success")
        self.consumer = deepcopy(common)

    def verify(self, name="candidate"):
        verify_browser_preview(self.registry, name, self.ctrl, self.candidate,
                               self.producer, self.consumer)

    def test_same_or_prior_successful_attempt(self):
        self.verify()
        self.producer["attempt"] = 1
        self.verify()

    def test_unknown_or_non_symbolic_registration(self):
        with self.assertRaisesRegex(ValueError, "unregistered"):
            self.verify("unknown")
        with self.assertRaisesRegex(ValueError, "invalid candidate ID"):
            self.verify("refs/heads/main")

    def test_invalid_controller_or_candidate_identity(self):
        for row, key, value in (
            (self.ctrl, "platform_sha", "c" * 40),
            (self.ctrl, "ref", "refs/heads/other"),
            (self.candidate, "repository_id", REPOSITORY_ID + 1),
            (self.candidate, "checkout", {"commit": "c" * 40, "tree": "0" * 40}),
        ):
            self.reject(row, key, value)

    def test_mismatched_run_source_artifact_or_attempt(self):
        for row, key, value in (
            (self.producer, "run_id", 13),
            (self.producer, "attempt", 3),
            (self.consumer, "attempt", 1),
            (self.producer, "artifact_id", 235),
            (self.consumer, "sha256", "f" * 64),
            (self.producer, "controller", {"commit": "a" * 40, "tree": "0" * 40}),
            (self.consumer, "candidate", {"commit": "c" * 40, "tree": "0" * 40}),
        ):
            self.reject(row, key, value)

    def test_failed_or_missing_producer(self):
        self.reject(self.producer, "conclusion", "failure")
        self.producer.pop("conclusion")
        with self.assertRaises(ValueError):
            self.verify()

    def test_no_identity_type_coercion(self):
        for malformed in (True, "234", 0, MAX_ID + 1):
            self.reject(self.consumer, "artifact_id", malformed)

    def reject(self, row, key, value):
        with self.subTest(key=key, value=value), self.assertRaises(ValueError):
            original = row[key]
            try:
                row[key] = value
                self.verify()
            finally:
                row[key] = original


if __name__ == "__main__":
    unittest.main(verbosity=2)
