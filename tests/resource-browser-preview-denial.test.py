import ast
import json
from contextlib import redirect_stdout
import io
from unittest.mock import patch
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from resource_browser_preview_checkout import _PREFLIGHT_DENIAL_CODES, denied_preflight_reason
from resource_browser_preview_preflight import __file__ as preflight_file


class DenialContracts(unittest.TestCase):
    def test_only_declared_typed_allowlist(self):
        tree = ast.parse(Path(preflight_file).read_text())
        declared = {node.args[0].value for node in ast.walk(tree)
                    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
                    and node.func.id == "Denied" and node.args and isinstance(node.args[0], ast.Constant)}
        self.assertEqual(_PREFLIGHT_DENIAL_CODES, declared)
        for code in declared:
            with self.subTest(code=code):
                data = json.dumps({"status":"denied","reason":code}).encode()
                result = SimpleNamespace(returncode=1, stdout=data, stderr=b"never display")
                self.assertEqual(denied_preflight_reason(result), code)

    def test_final_consumer_cli_preserves_known_reason_only(self):
        import resource_browser_preview_consumer_setup as setup

        for exception, reason in ((setup.Denied("github_tls_failure"), "github_tls_failure"),
                                  (setup.Denied("fresh_preflight_denied"), "fresh_preflight_denied"),
                                  (setup.Denied("unexpected runtime detail"), "preview_dependency_setup"),
                                  (ValueError("github_tls_failure"), "preview_dependency_setup")):
            out = io.StringIO()
            with self.subTest(reason=reason), redirect_stdout(out), patch.object(
                    setup, "setup_preview_consumer", side_effect=exception):
                self.assertEqual(setup.main(), 1)
            self.assertEqual(json.loads(out.getvalue()), {"status": "denied", "reason": reason})

    def test_unknown_unstructured_and_no_data_never_echo(self):
        for code, raw in ((0,b'{"status":"denied","reason":"github_denied"}'),
                          (-9,b'{"status":"denied","reason":"github_denied"}'),
                          (1,None), (1,b""), (1,b"x"*257), (1,b"\xff"),
                          (1,b'{"status":"denied","reason":"untrusted details"}'),
                          (1,b'{"status":"denied","reason":["github_denied"]}'),
                          (1,b'{"status":"denied","reason":"github_denied","detail":"private"}'),
                          (1,b'{"status":"denied","reason":"github_denied","reason":"github_denied"}'),
                          (1,b'{"status":"other","reason":"github_denied"}')):
            with self.subTest(code=code, raw=raw):
                self.assertEqual(denied_preflight_reason(SimpleNamespace(returncode=code, stdout=raw)),
                                 "fresh_preflight_denied")


if __name__ == "__main__":
    unittest.main(verbosity=2)
