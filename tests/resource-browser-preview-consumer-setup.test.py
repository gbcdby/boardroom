import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import resource_browser_preview_consumer_setup as target
from resource_browser_preview_checkout import _GIT_ENV, CANDIDATE_DIR, CONTROLLER_DIR, checked_git_pair, verify_checkout
from resource_browser_preview_dependencies import PURPOSE
from resource_browser_preview_preflight import _EXPECT
from resource_browser_preview_runtime import load_selected_runtime_binding

RUNTIME = dict(node="v24.22.3", abi="137", platform="linux", arch="x64", libc="2.39")
PROFILE = (target.native.ROOT / "scripts/resource_browser_profile.json").read_bytes()


def observe(controller, candidate):
    admission = dict(repository_id=1428690613, ref="refs/heads/main", registry=controller,
                     registry_sha256="e"*64, candidate_id="fixture", candidate=candidate)
    return dict(status="verified_checkout_data_only", run_id=10, attempt=2, controller=controller,
                admission=admission)


class ConsumerInputs(unittest.TestCase):
    def test_changed_admission_and_native_digest_fail(self):
        a = {"commit":"a"*40, "tree":"b"*40}
        pair = {"commit":"c"*40, "tree":"d"*40}
        verified = observe(a, pair)
        native = verified | dict(status="producer_metadata_only", producer=dict(
            run_id=10, attempt=1, artifact_id=42, sha256="f"*64, conclusion="success"))
        env = dict(GITHUB_SHA=a["commit"], RESOURCE_BROWSER_ARTIFACT_ID="42",
                   RESOURCE_BROWSER_ARTIFACT_SHA256="f"*64)
        self.assertEqual(target._inputs(env, native, verified)["producer"]["attempt"], 1)
        with self.assertRaisesRegex(ValueError,"artifact_identity"):
            target._inputs(env | {"RESOURCE_BROWSER_ARTIFACT_ID":"43"}, native, verified)
        with self.assertRaisesRegex(ValueError,"admission_changed"):
            target._inputs(env, native | {"attempt":1}, verified)


class FilesystemSetup(unittest.TestCase):
    def git(self, cwd, *args):
        subprocess.run(["/usr/bin/git", "-c", "user.email=fixture@example.invalid",
                        "-c", "user.name=Fixture", *args], cwd=cwd, check=True, env=_GIT_ENV,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def checkout(self, directory):
        directory.mkdir()
        self.git(directory, "init", "-q")
        (directory/"scripts").mkdir()
        (directory/"scripts/resource_browser_profile.json").write_bytes(PROFILE)
        (directory/"package-lock.json").write_text('{"packages":{"node_modules/ws":{"version":"8.22.0"}}}')
        (directory/"fixture.txt").write_text(directory.name)
        self.git(directory, "add", ".")
        self.git(directory, "commit", "-qm", "synthetic")
        return checked_git_pair(directory, require_clean=True)

    def archive(self, root, source, candidate, lock):
        stream = BytesIO()
        with tarfile.open(fileobj=stream, mode="w:gz") as tar:
            directory = tarfile.TarInfo("node_modules")
            directory.type = tarfile.DIRTYPE
            tar.addfile(directory)
            item = tarfile.TarInfo("node_modules/fixture.js")
            body = b"// fixture, never executed"
            item.size = len(body)
            tar.addfile(item, BytesIO(body))
        common = dict(schema=2, purpose=PURPOSE, controller=source, candidate=candidate)
        objects = {"environment.json": common | RUNTIME | {"lockSha256":lock},
                   "producer.json": common | {"runId":10,"attempt":1}}
        data = {n:(json.dumps(v, sort_keys=True)+"\n").encode() for n,v in objects.items()}
        data["node_modules.tar.gz"] = stream.getvalue()
        data["SHA256SUMS"] = "".join(hashlib.sha256(v).hexdigest()+"  "+k+"\n" for k,v in data.items()).encode()
        folder = root / target.DOWNLOAD_DIR
        folder.mkdir()
        raw = folder / "fixture.zip"
        with zipfile.ZipFile(raw, "w") as out:
            for filename, content in data.items():
                out.writestr(filename, content)
        return hashlib.sha256(raw.read_bytes()).hexdigest()

    def test_actual_git_zip_tar_binding_and_clean_publication(self):
        with tempfile.TemporaryDirectory() as scratch:
            workspace = Path(scratch).resolve()
            controller, candidate = workspace / CONTROLLER_DIR, workspace / CANDIDATE_DIR
            lhs, rhs = self.checkout(controller), self.checkout(candidate)
            tmp = workspace/"tmp"; tmp.mkdir()
            digest = self.archive(tmp, lhs, rhs, target.native._lock_sha(candidate))
            env = _EXPECT | dict(GITHUB_WORKSPACE=str(workspace), RUNNER_TEMP=str(tmp),
                GITHUB_SHA=lhs["commit"], GITHUB_RUN_ID="10", GITHUB_RUN_ATTEMPT="2",
                PREVIEW_CANDIDATE_ID="fixture", RESOURCE_BROWSER_ARTIFACT_ID="42",
                RESOURCE_BROWSER_ARTIFACT_SHA256=digest)
            verified = observe(lhs, rhs)
            receipt = verified | dict(status="producer_metadata_only", producer=dict(
                run_id=10, attempt=1, artifact_id=42, sha256=digest, conclusion="success"))
            approval = verified | {"status":"admitted_data_only"}
            def verify(actual_env, root):
                result = type("Result", (), dict(returncode=0, stdout=json.dumps(approval).encode()))()
                return verify_checkout(actual_env, root, invoke=lambda *_: result)
            with patch.dict(os.environ, env, clear=True), patch.object(target.native, "_runtime", return_value=RUNTIME):
                result = target.setup_preview_consumer(env, controller, receipt=lambda *_:receipt, checkout=verify)
                self.assertEqual(result["status"], "preview_dependencies_ready")
                self.assertTrue((candidate/"node_modules/fixture.js").is_file())
                binding = candidate/".agent-output/browser-preview-dependencies/runtime-binding.json"
                self.assertEqual(load_selected_runtime_binding(binding, 2, root=candidate)["source"], rhs)
                self.assertEqual(os.environ["GITHUB_SHA"], lhs["commit"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
