import hashlib
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import resource_browser_preview_runtime as target
import resource_owned_chromium as owner
from resource_browser_preview_provenance import REPOSITORY_ID

CONTROL = {"commit":"a"*40, "tree":"b"*40}
CANDIDATE = {"commit":"c"*40, "tree":"d"*40}
RUNTIME = dict(node="v24.22.3", abi="137", platform="linux", arch="x64", libc="2.39")
LOCK, DIGEST = "e"*64, "f"*64


class RuntimeContracts(unittest.TestCase):
    def setUp(self):
        for owner, key, value in ((target, "_candidate_context", (CANDIDATE, CONTROL, {"runId":10, "attempt":2}, 12, DIGEST)),
                                   (target.v1, "_git_identity", CANDIDATE), (target.v1, "_lock_sha", LOCK),
                                   (target.v1, "_runtime", RUNTIME)):
            p = patch.object(owner, key, return_value=value)
            p.start()
            self.addCleanup(p.stop)
        pair = {"repository_id":REPOSITORY_ID, "checkout":CANDIDATE}
        controller = dict(repository_id=REPOSITORY_ID, ref="refs/heads/main", checkout=CONTROL,
                          platform_sha=CONTROL["commit"], run_id=10, attempt=2)
        producer = dict(controller=CONTROL, candidate=CANDIDATE, run_id=10,
                        attempt=1, artifact_id=12, sha256=DIGEST, conclusion="success")
        consumer = {k:v for k,v in (producer | {"attempt":2}).items() if k != "conclusion"}
        base = dict(schema=2, purpose=target.PURPOSE, controller=CONTROL, candidate=CANDIDATE)
        self.metadata = {"environment.json":base | RUNTIME | dict(lockSha256=LOCK),
                         "producer.json":base | dict(runId=10, attempt=1)}
        self.raw = {k:(json.dumps(v,sort_keys=True)+"\n").encode() for k,v in self.metadata.items()}
        checksums = {k:hashlib.sha256(v).hexdigest() for k,v in self.raw.items()} | {"node_modules.tar.gz":"0"*64}
        self.binding = target.create_preview_runtime_binding(
            registry={"choice":pair}, name="choice", controller=controller, candidate=pair,
            producer=producer, consumer=consumer, runtime=RUNTIME, lock_sha256=LOCK, verified_hashes=checksums,
        )

    def test_explicit_v2_create_load_and_session(self):
        original_read = target.v1._read_json
        def read(path, *args):
            name = Path(path).name
            if name == "resource_browser_profile.json":
                return original_read(path, *args)
            if name == "binding.json":
                return b"ignored", dict(self.binding)
            return self.raw[name], self.metadata[name]
        with patch.object(target.v1, "_read_json", side_effect=read):
            self.assertEqual(target.load_selected_runtime_binding("binding.json", 2), self.binding)
        self.assertEqual(target.validate_selected_session_binding(self.binding), self.binding)
        with self.assertRaises(ValueError):
            target.validate_selected_session_binding(dict(self.binding))

    def test_close_helper_dispatch_preserves_explicit_v2(self):
        endpoint = "ws://127.0.0.1:12345/devtools/browser/owned"
        with patch.object(owner.subprocess, "run") as child, patch.object(owner, "parse_close_helper_receipt") as parse:
            unmarked = owner.close_browser_endpoint(endpoint, dict(self.binding))
            self.assertEqual(unmarked["helperErrorStage"], "binding-validation")
            child.assert_not_called()
            owner.close_browser_endpoint(endpoint, self.binding)
            args = child.call_args.args[0]
            self.assertEqual(args[-3], endpoint)
            self.assertEqual(json.loads(args[-1]), self.binding)
            self.assertIs(type(parse.call_args.args[-1]), target.PreviewBinding)

    def test_v1_default_unchanged_and_refuses_v2(self):
        with patch.object(target.v1, "_read_json", return_value=(b"ignored", dict(self.binding))):
            with self.assertRaises(ValueError):
                target.load_selected_runtime_binding("binding.json")
        with patch.object(target.v1, "load_runtime_binding", return_value={"schema":1}) as old:
            self.assertEqual(target.load_selected_runtime_binding("existing.json"), {"schema":1})
            old.assert_called_once()

    def test_context_and_metadata_changes_rejected(self):
        for key, value in (("controller", CANDIDATE), ("artifactDigest", "0"*64),
                           ("consumer", {"runId":10, "attempt":True})):
            binding = dict(self.binding) | {key:value}
            with self.subTest(key=key), self.assertRaises(ValueError):
                target.validate_preview_runtime_binding(binding)
        original_read = target.v1._read_json
        def read(path, *args):
            name = Path(path).name
            if name == "resource_browser_profile.json":
                return original_read(path, *args)
            if name == "binding.json":
                return b"ignored", dict(self.binding)
            return self.raw[name]+b" ", self.metadata[name]
        with patch.object(target.v1, "_read_json", side_effect=read):
            with self.assertRaisesRegex(ValueError, "retained metadata differs"):
                target.load_selected_runtime_binding("binding.json", 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
