import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import resource_browser_preview_acceptance as accepting
import resource_browser_preview_observation as target


class Observation(unittest.TestCase):
    def test_provisional_step_refuses_auth_before_load(self):
        with patch.object(accepting, "load_preview_observation") as load:
            with self.assertRaisesRegex(ValueError, "must not receive"):
                accepting.create_provisional_receipt(
                    {accepting.AUTH_MODE_ENV: "required", accepting.AUTH_TOKEN_ENV: "fixture"},
                    Path.cwd(), outcomes={}, report_upload={})
            load.assert_not_called()

    def test_offline_provisional_evidence_is_hash_bound(self):
        with tempfile.TemporaryDirectory() as raw:
            env = {"RUNNER_TEMP": str(Path(raw).resolve())}
            snapshot = dict(status="producer_metadata_only", run_id=1, attempt=1,
                            controller={}, admission={}, producer={})
            env["PREVIEW_OBSERVATION_SHA256"] = target.save_preview_observation(env, snapshot)
            self.assertEqual(target.load_preview_observation(env), snapshot)
            with patch.object(accepting, "create_positive_receipt") as authorize:
                accepting.create_provisional_receipt(env, Path.cwd(), outcomes={}, report_upload={})
                self.assertEqual(authorize.call_args.kwargs["refresh"](env, Path.cwd()), snapshot)
            path = target._root(env) / target._NAME
            path.write_text(json.dumps(snapshot | {"attempt": 2}))
            with self.assertRaisesRegex(ValueError, "digest mismatch"):
                target.load_preview_observation(env)


if __name__ == "__main__":
    unittest.main(verbosity=2)
