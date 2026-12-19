import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import resource_browser_preview_checkout as target

CONTROLLER = {"commit": "a" * 40, "tree": "b" * 40}
CANDIDATE = {"commit": "c" * 40, "tree": "d" * 40}


def context(root):
    return target._EXPECT | dict(GITHUB_WORKSPACE=str(root), GITHUB_SHA=CONTROLLER["commit"],
                                 GITHUB_RUN_ID="12", GITHUB_RUN_ATTEMPT="2", PREVIEW_CANDIDATE_ID="choice")


def result():
    return dict(status="admitted_data_only", run_id=12, attempt=2, controller=CONTROLLER,
                admission=dict(repository_id=target.REPOSITORY_ID, ref=target.FIXED_REF,
                               registry=CONTROLLER, registry_sha256="e" * 64,
                               candidate_id="choice", candidate=CANDIDATE))


class LocalReceiptContracts(unittest.TestCase):
    def test_exact_and_strict_json(self):
        env = context(Path("/workspace"))
        self.assertEqual(target.verified_admission(json.dumps(result()).encode(), CONTROLLER, env), result())
        for text in (b'{"attempt":2,"attempt":2}', b" " * 4097,
                     json.dumps(result() | {"attempt": True}).encode(),
                     json.dumps(result() | {"attempt": 1}).encode()):
            with self.subTest(size=len(text)), self.assertRaises(target.Denied):
                target.verified_admission(text, CONTROLLER, env)

    def test_fresh_denial_never_reads_candidate_git(self):
        root = Path("/workspace")
        with patch.object(Path, "resolve", return_value=root), patch.object(
                Path, "is_dir", return_value=True), \
             patch.object(target, "_trusted_subdir", side_effect=lambda p, n: p / n), \
             patch.object(target.os.path, "samefile", return_value=False), \
             patch.object(target, "checked_git_pair", return_value=CONTROLLER) as git:
            with self.assertRaisesRegex(target.Denied, "fresh_preflight_denied"):
                target.verify_checkout(context(root), root / target.CONTROLLER_DIR,
                                       invoke=lambda *_: SimpleNamespace(returncode=1, stdout=b""))
        self.assertEqual(git.call_count, 1)


class LocalGitContracts(unittest.TestCase):
    def git(self, cwd, *args):
        subprocess.run(["/usr/bin/git", "-c", "user.email=preview@example.invalid",
                        "-c", "user.name=Preview Test", *args], cwd=cwd, check=True,
                       env=target._GIT_ENV, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def synthesize(self, root, label):
        root.mkdir()
        self.git(root, "init", "-q")
        (root / "fixture.txt").write_text(label)
        self.git(root, "add", "fixture.txt")
        self.git(root, "commit", "-qm", "synthetic")
        return target.checked_git_pair(root, require_clean=True)

    def test_two_real_synthetic_git_checkouts(self):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch).resolve()
            controller = root / target.CONTROLLER_DIR
            candidate = root / target.CANDIDATE_DIR
            lhs = self.synthesize(controller, "controller")
            rhs = self.synthesize(candidate, "candidate")
            env = context(root) | {"GITHUB_SHA": lhs["commit"]}
            receipt = result() | {"controller": lhs, "admission": result()["admission"] | {"candidate": rhs}}
            ask = Mock(side_effect=lambda *_: SimpleNamespace(returncode=0, stdout=json.dumps(receipt).encode()))
            observed = target.verify_checkout(env, controller, invoke=ask)
            self.assertEqual(observed["admission"]["candidate"], rhs)
            self.assertEqual(env["GITHUB_SHA"], lhs["commit"])
            self.assertEqual(ask.call_count, 1)

            receipt["admission"]["candidate"] = lhs
            with self.assertRaisesRegex(target.Denied, "wrong_candidate_checkout"):
                target.verify_checkout(env, controller, invoke=ask)
            receipt["admission"]["candidate"] = rhs
            (candidate / "fixture.txt").write_text("changed")
            with self.assertRaisesRegex(target.Denied, "checkout_not_clean"):
                target.verify_checkout(env, controller, invoke=ask)
            (candidate / "fixture.txt").write_text("candidate")
            self.git(candidate, "update-index", "--assume-unchanged", "fixture.txt")
            with self.assertRaisesRegex(target.Denied, "checkout_index_not_plain"):
                target.verify_checkout(env, controller, invoke=ask)


if __name__ == "__main__":
    unittest.main(verbosity=2)
