import os
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import resource_browser_preview_http as http
import resource_browser_preview_checkout as checkout
import resource_browser_preview_preflight as preflight

TOKEN = "ghs_" + "T" * 36
AUTH = {http.AUTH_MODE_ENV: "required", http.AUTH_TOKEN_ENV: TOKEN}


class RunnerAuthContracts(unittest.TestCase):
    def test_opt_in_requires_safe_token_without_fallback(self):
        self.assertEqual(http.runner_auth_kwargs({}), {})
        self.assertEqual(http.runner_auth_kwargs(AUTH), {"runner_token": TOKEN})
        stateless = "ghs_12345_" + "M" * 80 + "." + "A" * 260 + "." + "Z_" * 90
        self.assertEqual(http.runner_auth_kwargs(AUTH | {http.AUTH_TOKEN_ENV: stateless}),
                         {"runner_token": stateless})
        with self.assertRaises(http.RunnerAuthError):
            http.runner_auth_kwargs(AUTH | {http.AUTH_TOKEN_ENV: "ghs_" + "D" * 4093})
        for broken in ({http.AUTH_MODE_ENV: "required"}, {http.AUTH_TOKEN_ENV: TOKEN},
                       AUTH | {http.AUTH_TOKEN_ENV: "ghs_bad\r\n"},
                       AUTH | {http.AUTH_MODE_ENV: "optional"}):
            with self.subTest(mode=broken.get(http.AUTH_MODE_ENV)), self.assertRaisesRegex(
                    http.RunnerAuthError, "^github_auth_required$"):
                http.runner_auth_kwargs(broken)

    @patch("http.client.HTTPSConnection")
    def test_only_fixed_requests_get_token_and_redirect_never_followed(self, connect):
        current = Mock(status=302)
        current.getheader.side_effect = lambda key, default=None: (
            "https://other.invalid/" if key == "Location" else default)
        con = connect.return_value
        con.getresponse.return_value = current
        transport = http.public_registry_reader(runner_token=TOKEN)
        for address in ("https://other.invalid/repos/gbcdby/boardroom",
                        http.BASE + "/actions/artifacts/12", http.BASE + "/git/ref/heads/other"):
            with self.assertRaises(ValueError):
                transport(address, 1024)
        connect.assert_not_called()
        self.assertEqual(transport(http.BASE + "/git/ref/heads/main", 1024).status, 302)
        connect.assert_called_once()
        self.assertEqual(connect.call_args.args, ("api.github.com",))
        self.assertEqual(con.request.call_args.args, ("GET", "/repos/gbcdby/boardroom/git/ref/heads/main"))
        self.assertEqual(con.request.call_args.kwargs["headers"]["Authorization"], "Bearer " + TOKEN)
        con.request.assert_called_once()
        current.read1.assert_not_called()

    @patch("http.client.HTTPSConnection")
    def test_actions_fixed_metadata_url_gets_auth(self, connect):
        response = Mock(status=404)
        response.getheader.return_value = None
        connect.return_value.getresponse.return_value = response
        read = http.public_actions_reader(runner_token=TOKEN)
        self.assertEqual(read(http.BASE + "/actions/runs/12/attempts/1/jobs?per_page=100", 1024).status, 404)
        request = connect.return_value.request.call_args
        self.assertEqual(request.args, ("GET", "/repos/gbcdby/boardroom/actions/runs/12/attempts/1/jobs?per_page=100"))
        self.assertEqual(request.kwargs["headers"]["Authorization"], "Bearer " + TOKEN)

    def test_only_isolated_preflight_child_receives_auth_never_git(self):
        values = preflight._EXPECT | AUTH | dict(GITHUB_SHA="a"*40, GITHUB_RUN_ID="1",
                                               GITHUB_RUN_ATTEMPT="1", PREVIEW_CANDIDATE_ID="fixture",
                                               UNRELATED_SECRET="opaque")
        with patch.object(checkout.subprocess, "run") as run:
            checkout.fresh_preflight(Path("."), values)
            passed = run.call_args.kwargs["env"]
            self.assertEqual(http.runner_auth_kwargs(passed), {"runner_token": TOKEN})
            self.assertNotIn("UNRELATED_SECRET", passed)
            self.assertNotIn(TOKEN, run.call_args.args[0])
        with patch.dict(os.environ, AUTH), patch.object(preflight.subprocess, "check_output") as output:
            preflight.git("rev-parse", "HEAD")
            checkout._run_git(Path("."), "rev-parse", "HEAD")
        for call in output.call_args_list:
            self.assertFalse(set(AUTH) & call.kwargs["env"].keys())
            self.assertNotIn(TOKEN, call.kwargs["env"].values())

    def test_required_without_token_denies_before_local_git(self):
        values = preflight._EXPECT | dict(GITHUB_SHA="a"*40, GITHUB_RUN_ID="1", GITHUB_RUN_ATTEMPT="1",
                                         PREVIEW_CANDIDATE_ID="fixture")
        values[http.AUTH_MODE_ENV] = "required"
        read_git, reader = Mock(), Mock()
        with self.assertRaisesRegex(preflight.Denied, "^github_auth_required$"):
            preflight.preflight(values, read_git=read_git, reader_factory=reader)
        read_git.assert_not_called()
        reader.assert_not_called()


if __name__ == "__main__":
    unittest.main(verbosity=2)
