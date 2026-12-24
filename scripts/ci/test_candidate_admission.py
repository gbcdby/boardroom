"""Contracts for admission only; no hosted run, real token or network is used."""
import copy
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location(
    "candidate_admission", Path(__file__).with_name("candidate_admission.py")
)
ci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci)

BASE = "a" * 40
HEAD = "b" * 40
TREE = "c" * 40
REPO = {"id": 1428690613, "full_name": "gbcdby/boardroom"}
OWNER = {"id": 137158171, "login": "gbcdby"}
TOKEN = "ghs_" + "x" * 40

ENV = {
    "GITHUB_REPOSITORY_ID": str(REPO["id"]),
    "GITHUB_REPOSITORY": REPO["full_name"],
    "GITHUB_ACTOR_ID": str(OWNER["id"]),
    "GITHUB_ACTOR": OWNER["login"],
    "GITHUB_TRIGGERING_ACTOR": OWNER["login"],
    "GITHUB_EVENT_NAME": "workflow_dispatch",
    "GITHUB_REF": "refs/heads/main",
    "GITHUB_SHA": BASE,
    "GITHUB_RUN_ID": "4321",
    "GITHUB_RUN_ATTEMPT": "2",
    "GITHUB_EVENT_PATH": "/test/event.json",
    "GITHUB_TOKEN": TOKEN,
}
EVENT = {
    "repository": REPO,
    "sender": OWNER,
    "inputs": {
        "candidate_mode": "true",
        "candidate_pr": "436",
        "candidate_base": BASE,
        "candidate_head": HEAD,
        "candidate_tree": TREE,
        "candidate_preset": "maintenance-pg-regressions",
        "browser_preview": "false",
        "browser_preview_candidate": "",
        "full_matrix": "false",
        "macos_native": "false",
        "postgres_web_only": "false",
        "postgres_regressions": "false",
        "postgres_regression_preset": "c1-private",
    },
}
PR = {
    "number": 436, "state": "open", "draft": True, "merged": False, "user": OWNER,
    "head": {"sha": HEAD, "repo": REPO},
    "base": {"sha": BASE, "repo": REPO, "ref": "main"},
}
REF = {"ref": "refs/heads/main", "object": {"sha": BASE, "type": "commit"}}
COMMIT = {"sha": HEAD, "tree": {"sha": TREE}}
COMPARE = {"base_commit": {"sha": BASE}, "merge_base_commit": {"sha": BASE},
           "status": "ahead", "ahead_by": 1, "behind_by": 0}
PR_PATH = "/pulls/436"
REF_PATH = "/git/ref/heads/main"
COMMIT_PATH = "/git/commits/" + HEAD
COMPARE_PATH = "/compare/" + BASE + "..." + HEAD


class AdmissionContracts(unittest.TestCase):
    def setUp(self):
        self.env = dict(ENV)
        self.event = copy.deepcopy(EVENT)
        self.responses = copy.deepcopy({
            PR_PATH: PR, REF_PATH: REF, COMMIT_PATH: COMMIT, COMPARE_PATH: COMPARE,
        })
        self.get = mock.Mock(side_effect=lambda path: self.responses[path])
        self.factory = mock.Mock(return_value=self.get)
        self.read_event = mock.Mock(return_value=self.event)
        self.git = mock.Mock(side_effect=lambda *args: {
            ("rev-parse", "--show-prefix"): b"\n",
            ("rev-parse", "HEAD^{commit}"): (BASE + "\n").encode(),
            ("status", "--porcelain=v1", "--untracked-files=normal"): b"",
        }[args])

    def admit(self):
        return ci.preflight(
            self.env, read_event=self.read_event, read_git=self.git,
            reader_factory=self.factory,
        )

    def denied(self, *, no_network=False):
        with self.assertRaises(ci.Denied):
            self.admit()
        if no_network:
            self.factory.assert_not_called()
            self.get.assert_not_called()

    def test_exact_draft_receipt_and_fixed_api_calls(self):
        receipt = self.admit()
        self.assertEqual(receipt, {
            "schema_version": 1,
            "repository_id": REPO["id"], "repository": REPO["full_name"],
            "actor_id": OWNER["id"], "actor": OWNER["login"],
            "run_id": 4321, "run_attempt": 2, "pr": 436,
            "preset": "maintenance-pg-regressions",
            "controller_sha": BASE, "base_sha": BASE,
            "subject_sha": HEAD, "subject_tree": TREE,
        })
        self.factory.assert_called_once_with(TOKEN)
        self.assertEqual(self.get.call_args_list, [
            mock.call(PR_PATH), mock.call(REF_PATH), mock.call(COMMIT_PATH),
            mock.call(COMPARE_PATH), mock.call(PR_PATH), mock.call(REF_PATH),
        ])

    def test_other_fixed_preset_and_ready_pr(self):
        self.event["inputs"]["candidate_preset"] = "maintenance-ready-readonly"
        self.responses[PR_PATH]["draft"] = False
        self.assertEqual(self.admit()["preset"], "maintenance-ready-readonly")

    def test_platform_rejections_before_network(self):
        for key, value in (
            ("GITHUB_REPOSITORY_ID", "1"),
            ("GITHUB_REPOSITORY", "other/repo"),
            ("GITHUB_ACTOR_ID", "1"),
            ("GITHUB_ACTOR", "other"),
            ("GITHUB_TRIGGERING_ACTOR", "other"),
            ("GITHUB_REF", "refs/heads/other"),
            ("GITHUB_EVENT_NAME", "issues"),
            ("GITHUB_SHA", "0" * 39),
            ("GITHUB_RUN_ID", "01"),
            ("GITHUB_RUN_ATTEMPT", "0"),
            ("GITHUB_EVENT_PATH", "relative.json"),
            ("GITHUB_TOKEN", ""),
        ):
            with self.subTest(key=key):
                self.env = dict(ENV)
                self.env[key] = value
                self.denied(no_network=True)

    def test_event_input_rejections_before_network(self):
        for key, value in (
            ("candidate_mode", True), ("candidate_mode", "false"),
            ("candidate_pr", "0"), ("candidate_pr", "0436"),
            ("candidate_pr", "436/commits"), ("candidate_pr", 436),
            ("candidate_pr", "9007199254740992"),
            ("candidate_head", HEAD.upper()), ("candidate_head", HEAD + "\n"),
            ("candidate_base", HEAD), ("candidate_tree", "main"),
            ("candidate_preset", "maintenance-ready-readonly\n"),
            ("candidate_preset", "../../scripts"),
            ("browser_preview", "true"), ("browser_preview_candidate", "other"),
            ("macos_native", "true"), ("full_matrix", "no"), ("full_matrix", "true"),
            ("postgres_web_only", "true"), ("postgres_web_only", False),
            ("postgres_regressions", "true"), ("postgres_regressions", False),
            ("postgres_regression_preset", "memory-data"), ("postgres_regression_preset", "transaction-data"), ("postgres_regression_preset", "decision-data"), ("postgres_regression_preset", None), ("postgres_regression_preset", ""),
            ("mb1_isolation", "true"), ("mb1_isolation", False),
            ("arbitrary_command", "echo hi"),
        ):
            with self.subTest(key=key, value=value):
                self.event["inputs"] = dict(EVENT["inputs"], **{key: value})
                self.denied(no_network=True)
        for key in ("candidate_mode", "candidate_pr", "candidate_head",
                    "candidate_base", "candidate_tree", "candidate_preset"):
            with self.subTest(absent=key):
                self.event["inputs"] = dict(EVENT["inputs"])
                del self.event["inputs"][key]
                self.denied(no_network=True)

    def test_event_identity_and_checkout_rejections(self):
        for key in ("repository", "sender"):
            with self.subTest(key=key):
                saved = self.event[key]
                self.event[key] = {"id": 1}
                self.denied(no_network=True)
                self.event[key] = saved
        for git_response in (b"subdir/\n", b"unexpected"):
            self.git.side_effect = None
            self.git.return_value = git_response
            self.denied(no_network=True)
        self.git.side_effect = [b"\n", (HEAD + "\n").encode(), b""]
        self.denied(no_network=True)
        self.git.side_effect = [b"\n", (BASE + "\n").encode(), b"M altered\n"]
        self.denied(no_network=True)

    def test_pr_main_commit_compare_rejections(self):
        mutations = (
            (PR_PATH, ("number",), 437), (PR_PATH, ("state",), "closed"),
            (PR_PATH, ("merged",), True), (PR_PATH, ("draft",), 1),
            (PR_PATH, ("user", "id"), 1), (PR_PATH, ("user", "login"), "other"),
            (PR_PATH, ("head", "repo"), None),
            (PR_PATH, ("head", "repo", "id"), 2),
            (PR_PATH, ("head", "repo", "full_name"), "other/repo"),
            (PR_PATH, ("head", "sha"), "d" * 40),
            (PR_PATH, ("base", "sha"), "d" * 40),
            (PR_PATH, ("base", "repo", "id"), 2),
            (PR_PATH, ("base", "ref"), "not-main"),
            (REF_PATH, ("ref",), "refs/heads/other"),
            (REF_PATH, ("object", "sha"), "d" * 40),
            (REF_PATH, ("object", "type"), "tag"),
            (COMMIT_PATH, ("sha",), "d" * 40),
            (COMMIT_PATH, ("tree", "sha"), "d" * 40),
            (COMPARE_PATH, ("base_commit", "sha"), HEAD),
            (COMPARE_PATH, ("merge_base_commit", "sha"), HEAD),
            (COMPARE_PATH, ("status",), "diverged"),
            (COMPARE_PATH, ("ahead_by",), False),
            (COMPARE_PATH, ("behind_by",), 1),
        )
        for path, keys, value in mutations:
            with self.subTest(path=path, keys=keys):
                self.responses = copy.deepcopy({
                    PR_PATH: PR, REF_PATH: REF, COMMIT_PATH: COMMIT, COMPARE_PATH: COMPARE,
                })
                target = self.responses[path]
                for key in keys[:-1]:
                    target = target[key]
                target[keys[-1]] = value
                self.denied()

    def test_stale_at_end(self):
        stale_pr = copy.deepcopy(PR)
        stale_pr["head"]["sha"] = "d" * 40
        self.get.side_effect = [PR, REF, COMMIT, COMPARE, stale_pr, REF]
        self.denied()
        stale_main = copy.deepcopy(REF)
        stale_main["object"]["sha"] = "d" * 40
        self.get.side_effect = [PR, REF, COMMIT, COMPARE, PR, stale_main]
        self.denied()

    def test_api_failure_and_malformed_missing(self):
        for bad in (None, [], {}, {"state": "open"}):
            with self.subTest(bad=bad):
                self.get.side_effect = [bad]
                self.denied()
        self.get.side_effect = OSError("private-token-example")
        with self.assertRaises(ci.Denied) as error:
            self.admit()
        self.assertNotIn("private-token-example", str(error.exception))


class TransportContracts(unittest.TestCase):
    def setUp(self):
        self.conn = mock.Mock()
        self.conn.sock = mock.Mock()
        self.response = mock.Mock()
        self.conn.getresponse.return_value = self.response
        self.response.status = 200
        self.response.getheader.side_effect = lambda key, default=None: default
        self.response.read1.side_effect = [b'{"number":436}', b""]
        patcher = mock.patch.object(ci.http.client, "HTTPSConnection", return_value=self.conn)
        self.https = patcher.start()
        self.addCleanup(patcher.stop)
        self.get = ci.github_reader(TOKEN)

    def test_fixed_https_get_and_ephemeral_token(self):
        self.assertEqual(self.get(PR_PATH), {"number": 436})
        self.https.assert_called_once()
        self.assertEqual(self.https.call_args.args, ("api.github.com",))
        method, target = self.conn.request.call_args.args
        self.assertEqual((method, target), ("GET", "/repos/gbcdby/boardroom/pulls/436"))
        headers = self.conn.request.call_args.kwargs["headers"]
        self.assertEqual(headers["Authorization"], "Bearer " + TOKEN)
        self.assertEqual(headers["Accept-Encoding"], "identity")
        self.assertEqual(headers["X-GitHub-Api-Version"], "2022-11-28")
        self.conn.close.assert_called_once_with()

    def test_rejected_paths_before_connection(self):
        for path in ("https://evil.invalid/pulls/436", "/pulls/436?x=1",
                     "/pulls/0436", "/pulls/436/commits", "//pulls/436",
                     "/git/ref/heads/main\n", "/git/ref/heads/other",
                     "/compare/" + BASE + "..." + "main"):
            with self.subTest(path=path), self.assertRaises(ci.Denied):
                self.get(path)
        self.https.assert_not_called()

    def test_redirect_refused_without_read_or_follow(self):
        self.response.status = 302
        self.response.getheader.return_value = "https://evil.invalid"
        with self.assertRaises(ci.Denied):
            self.get(PR_PATH)
        self.https.assert_called_once()
        self.response.read1.assert_not_called()
        self.conn.close.assert_called_once_with()

    def test_response_size_encoding_status_and_malformed_json(self):
        cases = (
            (200, {"Content-Length": str(ci._MAX_BODY + 1)}, b""),
            (200, {"Content-Length": "1000x"}, b""),
            (200, {"Content-Length": "5"}, b"{}"),
            (200, {"Content-Encoding": "gzip"}, b"{}"),
            (200, {}, b'{"key":1,"key":2}'),
            (200, {}, b'{"n":NaN}'),
            (200, {}, b'[]'),
            (200, {}, b'\xff'),
            (403, {}, b'{"secret":"private-token-example"}'),
            (429, {}, b'{}'),
        )
        for status, headers, data in cases:
            with self.subTest(status=status, headers=headers, data=data):
                self.response.status = status
                self.response.getheader.side_effect = (
                    lambda key, default=None: headers.get(key, default)
                )
                self.response.read1.side_effect = [data, b""]
                with self.assertRaises(ci.Denied) as error:
                    self.get(PR_PATH)
                self.assertNotIn("private-token-example", str(error.exception))

    def test_actual_chunked_size_limit(self):
        with mock.patch.object(ci, "_MAX_BODY", 8):
            self.response.read1.side_effect = [b"123456789", b""]
            with self.assertRaises(ci.Denied):
                self.get(PR_PATH)

    def test_deadline_before_connection(self):
        with mock.patch.object(ci.time, "monotonic", return_value=100):
            get = ci.github_reader(TOKEN)
        with mock.patch.object(ci.time, "monotonic", return_value=131):
            with self.assertRaises(ci.Denied):
                get(PR_PATH)
        self.https.assert_not_called()


class CliContracts(unittest.TestCase):
    def test_duplicate_event_and_event_size(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "event.json"
            path.write_bytes(b'{"candidate_pr":"436","candidate_pr":"437"}')
            with self.assertRaises(ci.Denied):
                ci.event_reader(path)
            path.write_bytes(json.dumps(EVENT).encode())
            self.assertEqual(ci.event_reader(path), EVENT)
            with mock.patch.object(ci, "_MAX_EVENT", 2):
                with self.assertRaises(ci.Denied):
                    ci.event_reader(path)

    def test_cli_sanitized_denial_no_raw_context(self):
        output = io.StringIO()
        with mock.patch.object(ci.sys, "argv", ["candidate_admission.py"]), \
             mock.patch.object(ci, "preflight", side_effect=ci.Denied("github_unavailable")), \
             mock.patch.object(ci.sys, "stdout", output):
            self.assertEqual(ci.main(), 1)
        self.assertEqual(json.loads(output.getvalue()),
                         {"status": "denied", "reason": "github_unavailable"})

    def test_cli_extra_arguments_denied_without_network(self):
        output = io.StringIO()
        with mock.patch.object(ci.sys, "argv", ["candidate_admission.py", "arbitrary"]), \
             mock.patch.object(ci, "preflight") as preflight, \
             mock.patch.object(ci.sys, "stdout", output):
            self.assertEqual(ci.main(), 1)
            preflight.assert_not_called()
        self.assertEqual(json.loads(output.getvalue()),
                         {"status": "denied", "reason": "invalid_invocation"})


if __name__ == "__main__":
    unittest.main()
