"""PG-fresh F1 allocator pure admission and persistence controls (no engine)."""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Lock
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import fresh_pg_allocator as f

class Provider:
    def __init__(self):
        self.creates = 0
        self.verifies = 0
        self.error = False
        self.bad = False
        self.identity = "test-only"
        self.verify_error = None
        self.mu = Lock()
    def preflight(self):
        return {"profile": f.PROFILE, "daemon": self.identity}
    def allocate(self, journal):
        with self.mu:
            self.creates += 1
        journal.before("data-volume")
        if self.error:
            raise f.Blocked("create_outcome_unknown")
        journal.after("data-volume", {"name": "private-fake"})
        return {"fixture": journal.state["installationId"]}
    def verify(self, state):
        self.verifies += 1
        if self.verify_error: raise self.verify_error
        if self.bad:
            raise f.Blocked("ownership_changed")

class Tests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.provider = Provider()
    def tearDown(self):
        self.tmp.cleanup()
    def reserve(self, request="request-A"):
        return f.reserve(self.root, request, self.provider)
    def test_exact_repeat_returns_same_receipt_once_and_rechecks_physical_identity(self):
        first = self.reserve()
        second = self.reserve()
        self.assertEqual(first, second)
        self.assertEqual(self.provider.creates, 1)
        self.assertEqual(self.provider.verifies, 2)
        self.provider.bad = True
        with self.assertRaisesRegex(f.Blocked, "ownership_changed"):
            self.reserve()
        self.assertEqual(self.provider.creates, 1)
        self.assertEqual(f.read_record(self.root,"request-A")["state"],"blocked")
        self.provider.bad=False
        with self.assertRaisesRegex(f.Blocked,"reservation_incomplete"):
            self.reserve()
    def test_unknown_is_durable_and_never_reallocated(self):
        self.provider.error = True
        with self.assertRaisesRegex(f.Blocked, "create_outcome_unknown"):
            self.reserve()
        self.provider.error = False
        with self.assertRaisesRegex(f.Blocked, "reservation_incomplete"):
            self.reserve()
        self.assertEqual(self.provider.creates, 1)
        state = f.read_record(self.root, "request-A")
        self.assertEqual(state["state"], "blocked")
        self.assertEqual(state["pending"], "data-volume")
    def test_concurrent_same_request_one_allocation(self):
        gate = Barrier(2)
        def call():
            gate.wait()
            return self.reserve()
        with ThreadPoolExecutor(max_workers=2) as ex:
            a, b = list(ex.map(lambda _: call(), range(2)))
        self.assertEqual(a, b)
        self.assertEqual(self.provider.creates, 1)
    def test_traversal_and_dsn_rejected_before_provider(self):
        for bad in ["../anything", "postgres://example/db", "", "a\n", "x"*129]:
            with self.assertRaisesRegex(f.Blocked, "request_id_invalid"):
                self.reserve(bad)
        self.assertEqual(self.provider.creates, 0)
    def test_tamper_and_symlink_rejected_before_allocation(self):
        self.reserve()
        rec = self.root / f.record_name("request-A")
        raw = json.loads(rec.read_text())
        raw["body"]["requestDigest"] = "0"*64
        rec.write_text(json.dumps(raw))
        with self.assertRaisesRegex(f.Blocked, "ledger_integrity"):
            self.reserve()
        rec.unlink()
        rec.symlink_to("/etc/passwd")
        with self.assertRaises(f.Blocked):
            self.reserve()
        self.assertEqual(self.provider.creates, 1)
    def test_different_intent_cannot_be_admitted(self):
        self.reserve()
        with f.Ledger(self.root) as ledger:
            state = ledger.read("request-A")
            state["intent"] = {"requestId":"request-A", "profile":"deliberate-other-contract"}
            state["requestDigest"] = f.digest(state["intent"])
            ledger.write("request-A", state)
        with self.assertRaisesRegex(f.Blocked, "request_intent_conflict"):
            self.reserve()
        self.assertEqual(self.provider.creates, 1)
    def test_durability_failure_prohibits_allocation(self):
        with patch.object(f, "sync_file", side_effect=OSError("fixture fsync failed")):
            with self.assertRaisesRegex(f.Blocked, "ledger_durability_unproved"):
                self.reserve()
        self.assertEqual(self.provider.creates, 0)
    def test_rehashed_wrong_receipt_binding_rejected(self):
        self.reserve()
        with f.Ledger(self.root) as ledger:
            state=ledger.read("request-A")
            state["reservation"]["requestId"]="other"
            ledger.write("request-A",state)
        with self.assertRaisesRegex(f.Blocked,"reservation_receipt_changed"):
            self.reserve()
        self.assertEqual(self.provider.creates,1)
    def test_provider_identity_drift_durably_quarantines_complete_receipt(self):
        old=self.reserve()
        self.provider.identity="another-daemon"
        with self.assertRaisesRegex(f.Blocked,"provider_identity_changed"):
            self.reserve()
        held=f.read_record(self.root,"request-A")
        self.assertEqual(held["state"],"blocked")
        self.assertEqual(held["reservation"],old)
        self.provider.identity="test-only"
        with self.assertRaisesRegex(f.Blocked,"reservation_incomplete"):
            self.reserve()
        self.assertEqual(self.provider.creates,1)
    def test_controlled_unexpected_verify_exception_durably_quarantines(self):
        old=self.reserve()
        self.provider.verify_error=OSError("fixture native observation failure")
        with self.assertRaisesRegex(f.Blocked,"reservation_verification_unproved"):
            self.reserve()
        held=f.read_record(self.root,"request-A")
        self.assertEqual(held["state"],"blocked")
        self.assertEqual(held["reservation"],old)
        self.provider.verify_error=None
        with self.assertRaisesRegex(f.Blocked,"reservation_incomplete"):
            self.reserve()
    def test_malformed_receipt_is_durably_quarantined_before_physical_verify(self):
        self.reserve()
        with f.Ledger(self.root) as ledger:
            state=ledger.read("request-A")
            state["reservation"]=["malformed"]
            ledger.write("request-A",state)
        with self.assertRaisesRegex(f.Blocked,"reservation_receipt_changed"):
            self.reserve()
        held=f.read_record(self.root,"request-A")
        self.assertEqual(held["state"],"blocked")
        self.assertEqual(held["reservation"],["malformed"])
        with self.assertRaisesRegex(f.Blocked,"reservation_incomplete"):
            self.reserve()
    def test_ledger_acquisition_token_invalidates_after_reacquire(self):
        ledger = f.Ledger(self.root)
        with self.assertRaisesRegex(f.Blocked, "ledger_not_held"):
            _ = ledger.acquisition_token
        with ledger:
            token = ledger.acquisition_token
            old_fds = (ledger.fd, ledger.lockfd)
            ledger.assert_acquisition(token)
            with self.assertRaisesRegex(f.Blocked, "ledger_already_held"):
                ledger.__enter__()
            ledger.assert_acquisition(token)
        with self.assertRaisesRegex(f.Blocked, "ledger_not_held"):
            ledger.assert_acquisition(token)
        with ledger:
            new_token = ledger.acquisition_token
            self.assertIsNot(new_token, token)
            ledger.assert_acquisition(new_token)
            with self.assertRaisesRegex(f.Blocked, "ledger_acquisition_changed"):
                ledger.assert_acquisition(token)
            print("ledger_reacquisition_fd_reused", old_fds == (ledger.fd, ledger.lockfd))

    def test_ledger_exceptional_exit_invalidates_token(self):
        ledger = f.Ledger(self.root)
        with self.assertRaisesRegex(RuntimeError, "fixture body"):
            with ledger:
                token = ledger.acquisition_token
                raise RuntimeError("fixture body")
        self.assertIsNone(ledger.fd)
        self.assertIsNone(ledger.lockfd)
        with self.assertRaisesRegex(f.Blocked, "ledger_not_held"):
            ledger.assert_acquisition(token)
        with ledger:
            with self.assertRaisesRegex(f.Blocked, "ledger_acquisition_changed"):
                ledger.assert_acquisition(token)

    def test_ledger_failed_enter_never_issues_token_or_leaks_lock(self):
        ledger = f.Ledger(self.root)
        with patch.object(f, "sync_file", side_effect=RuntimeError("fixture fsync")):
            with self.assertRaisesRegex(RuntimeError, "fixture fsync"):
                ledger.__enter__()
        self.assertIsNone(ledger.fd)
        self.assertIsNone(ledger.lockfd)
        with self.assertRaisesRegex(f.Blocked, "ledger_not_held"):
            _ = ledger.acquisition_token
        with ledger:
            ledger.assert_acquisition(ledger.acquisition_token)

    def test_cli_no_dsn_path_or_unapproved_profile(self):
        for args in [["reserve", "--request-id","x","--profile",f.PROFILE,"--dsn","postgres://existing"],
                     ["reserve","--request-id","x","--profile",f.PROFILE,"--ledger-root","/tmp/anything"],
                     ["reserve","--request-id","x","--profile","other"]]:
            with self.assertRaises(SystemExit):
                f.parse_args(args)

if __name__ == "__main__":
    unittest.main()
