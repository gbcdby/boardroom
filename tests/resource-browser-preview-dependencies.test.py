import hashlib
from io import BytesIO
import json
from pathlib import Path
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from resource_browser_preview_dependencies import PURPOSE, _verify_members, verified_preview_dependencies
from resource_browser_preview_provenance import REPOSITORY_ID
from resource_browser_raw_artifact import _receipt

CONTROL = {"commit": "a"*40, "tree": "b"*40}
CANDIDATE = {"commit": "c"*40, "tree": "d"*40}
RUNTIME = dict(node="v24.22.3", abi="137", platform="linux", arch="x64", libc="2.39")
LOCK = "e"*64


def fixture(*, mutate_env=None, mutate_meta=None, duplicate=False, bad_sums=False, corrupt=False):
    stamp = dict(schema=2, purpose=PURPOSE, controller=CONTROL, candidate=CANDIDATE)
    env = stamp | RUNTIME | dict(lockSha256=LOCK)
    meta = stamp | dict(runId=10, attempt=1)
    if mutate_env:
        env.update(mutate_env)
    if mutate_meta:
        meta.update(mutate_meta)
    data = {"environment.json": (json.dumps(env, sort_keys=True)+"\n").encode(),
            "producer.json": (json.dumps(meta, sort_keys=True)+"\n").encode(),
            "node_modules.tar.gz": b"opaque fixture, never unpacked"}
    if duplicate:
        data["producer.json"] = b'{"schema":2,'+data["producer.json"][1:]
    sums = "".join(hashlib.sha256(raw).hexdigest()+"  "+name+"\n" for name, raw in data.items()).encode()
    data["SHA256SUMS"] = sums + sums if bad_sums else sums
    if corrupt:
        data["node_modules.tar.gz"] += b"x"
    out = BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        for name, raw in data.items():
            archive.writestr(name, raw)
    return out.getvalue()


def evidence(raw):
    digest = hashlib.sha256(raw).hexdigest()
    return dict(registry={"preview": dict(repository_id=REPOSITORY_ID, checkout=CANDIDATE)}, name="preview",
                controller=dict(repository_id=REPOSITORY_ID, ref="refs/heads/main",
                                platform_sha=CONTROL["commit"], checkout=CONTROL, run_id=10, attempt=2),
                candidate=dict(repository_id=REPOSITORY_ID, checkout=CANDIDATE),
                producer=dict(controller=CONTROL, candidate=CANDIDATE, run_id=10, attempt=1,
                              artifact_id=12, sha256=digest, conclusion="success"),
                consumer=dict(controller=CONTROL, candidate=CANDIDATE, run_id=10, attempt=2,
                              artifact_id=12, sha256=digest), runtime=RUNTIME, lock_sha256=LOCK)


class InMemoryEvidenceContracts(unittest.TestCase):
    def check(self, raw, **overrides):
        obs = evidence(raw) | overrides
        _receipt(BytesIO(raw), obs["producer"]["sha256"])
        with zipfile.ZipFile(BytesIO(raw)) as archive:
            return _verify_members(archive.open, *(obs[k] for k in
                                   ("controller", "candidate", "producer", "runtime", "lock_sha256")))

    def test_real_zip_same_run_earlier_attempt(self):
        self.assertEqual(set(self.check(fixture())),
                         {"environment.json", "producer.json", "node_modules.tar.gz"})

    def test_malformed_and_duplicate_and_changed_member(self):
        for raw in (fixture(duplicate=True), fixture(bad_sums=True), fixture(corrupt=True)):
            with self.assertRaises(ValueError):
                self.check(raw)

    def test_wrong_schema_run_attempt_identity_and_runtime(self):
        for raw in (fixture(mutate_meta={"schema": 1}), fixture(mutate_meta={"runId": 11}),
                    fixture(mutate_meta={"attempt": True}), fixture(mutate_meta={"attempt": 2}),
                    fixture(mutate_env={"candidate": CONTROL}), fixture(mutate_env={"libc": "2.38"})):
            with self.assertRaises(ValueError):
                self.check(raw)
        with self.assertRaisesRegex(ValueError, "lock mismatch"):
            self.check(fixture(), lock_sha256="f"*64)


class PrivateStagingContracts(unittest.TestCase):
    def test_stage_cleanup_and_artifact_id_mismatch(self):
        with tempfile.TemporaryDirectory() as scratch:
            parent = Path(scratch)
            raw = fixture()
            path = parent / "outer.zip"
            path.write_bytes(raw)
            data = evidence(raw)
            with verified_preview_dependencies(path, owned_parent=parent, **data) as (staged, fills):
                self.assertTrue((staged / "node_modules.tar.gz").is_file())
                self.assertEqual(len(fills), 3)
            self.assertFalse(staged.exists())
            data["consumer"]["artifact_id"] = 13
            with self.assertRaisesRegex(ValueError, "artifact mismatch"):
                with verified_preview_dependencies(path, owned_parent=parent, **data):
                    self.fail("invalid metadata must not yield staging")


if __name__ == "__main__":
    unittest.main(verbosity=2)
