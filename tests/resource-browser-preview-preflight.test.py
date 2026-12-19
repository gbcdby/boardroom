import hashlib
import json
from pathlib import Path
import socket
import ssl
import sys
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from resource_browser_preview_preflight import Denied, _EXPECT, preflight
from resource_browser_preview_registry import RegistryWithdrawn
from unittest.mock import patch

COMMIT, TREE = "a" * 40, "b" * 40
PAIR = {"commit": "c" * 40, "tree": "d" * 40}
RAW = json.dumps({"schema": 1, "candidates": {"preview": PAIR}}).encode()


class PreflightContracts(unittest.TestCase):
    def env(self, **changes):
        return _EXPECT | dict(GITHUB_SHA=COMMIT, GITHUB_RUN_ID="12", GITHUB_RUN_ATTEMPT="2",
                              PREVIEW_CANDIDATE_ID="preview") | changes

    def git(self, raw=RAW, entry=None):
        if entry is None:
            oid = hashlib.sha1(f"blob {len(raw)}\0".encode("ascii") + raw).hexdigest().encode("ascii")
            entry = b"100644 blob " + oid + b"\t.github/browser-preview-candidates.json\0"
        return Mock(side_effect=[b"\n", (COMMIT+"\n"+TREE+"\n").encode(), entry,
                                 str(len(raw)).encode(), raw])

    @patch("resource_browser_preview_preflight.resolve_preview", return_value={"candidate": PAIR})
    def test_measured_controller_and_exact_frozen_pair(self, resolve):
        git = self.git()
        result = preflight(self.env(), git, Mock())
        self.assertEqual(result["status"], "admitted_data_only")
        self.assertEqual(result["controller"], {"commit": COMMIT, "tree": TREE})
        self.assertEqual(result["attempt"], 2)
        self.assertEqual(resolve.call_args.args[1:], ("preview", PAIR))
        self.assertEqual(resolve.call_args.kwargs["measured_original"], ({"commit": COMMIT, "tree": TREE}, RAW))
        self.assertEqual(git.call_args_list[2].args,
                         ("ls-tree", "-z", COMMIT, "--", ".github/browser-preview-candidates.json"))

    def test_invalid_context_stops_before_git(self):
        for change in (dict(GITHUB_TRIGGERING_ACTOR="other"), dict(GITHUB_ACTOR_ID="2"),
                       dict(GITHUB_REF="refs/heads/other"), dict(GITHUB_RUN_ATTEMPT="00"),
                       dict(PREVIEW_CANDIDATE_ID="refs/heads/main")):
            git = Mock()
            with self.subTest(change=change), self.assertRaisesRegex(Denied, "invalid_invocation"):
                preflight(self.env(**change), git, Mock())
            git.assert_not_called()

    def test_missing_empty_and_symlink_stop_before_network(self):
        for git, reason in ((self.git(entry=b""), "frozen_registry_absent"),
                            (self.git(raw=b'{"schema":1,"candidates":{}}'), "not_frozen_approved"),
                            (self.git(entry=b"120000 blob xxx"), "invalid_frozen_registry")):
            reader = Mock()
            with self.subTest(reason=reason), self.assertRaisesRegex(Denied, reason):
                preflight(self.env(), git, reader)
            reader.assert_not_called()

    def test_http_reason_codes(self):
        for status, limited, reason in ((429, False, "github_rate_limited"),
                                       (403, True, "github_rate_limited"),
                                       (403, False, "github_denied"),
                                       (404, False, "github_unavailable")):
            def make_reader(on_status):
                on_status(status, limited)
            with self.subTest(status=status, limited=limited), self.assertRaisesRegex(Denied, reason):
                preflight(self.env(), self.git(), make_reader)

    def test_transport_and_verified_withdrawal_are_distinct(self):
        for error, reason in ((socket.gaierror("private"), "github_dns_failure"),
                              (ssl.SSLError("private"), "github_tls_failure"),
                              (TimeoutError("private"), "github_no_response"),
                              (RegistryWithdrawn("private"), "withdrawn_from_verified_registry")):
            with self.subTest(reason=reason), self.assertRaisesRegex(Denied, "^"+reason+"$"), \
                 patch("resource_browser_preview_preflight.resolve_preview", side_effect=error):
                preflight(self.env(), self.git(), Mock())


if __name__ == "__main__":
    unittest.main(verbosity=2)
