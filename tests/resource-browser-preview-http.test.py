import io
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from resource_browser_preview_http import BASE, public_actions_reader, public_registry_reader


class TransportContracts(unittest.TestCase):
    def response(self, data=b"{}", status=200, headers=None):
        reply = Mock(status=status)
        reply.getheader.side_effect = lambda name, default=None: (headers or {}).get(name, default)
        reply.read1.side_effect = io.BytesIO(data).read
        return reply

    @patch("http.client.HTTPSConnection")
    def test_fixed_tls_no_credentials(self, connect):
        connection = connect.return_value
        connection.getresponse.return_value = self.response(headers={"Content-Length": "2"})
        url = BASE + "/git/ref/heads/main"
        self.assertEqual(public_registry_reader()(url, 8).body, b"{}")
        args, kwargs = connection.request.call_args
        self.assertEqual(args, ("GET", "/repos/gbcdby/boardroom/git/ref/heads/main"))
        self.assertFalse({"authorization", "cookie"} & {k.lower() for k in kwargs["headers"]})
        self.assertTrue(connect.call_args.kwargs["context"].check_hostname)
        connection.close.assert_called_once()

    @patch("http.client.HTTPSConnection")
    def test_wrong_address_rejected_before_network(self, connect):
        get = public_registry_reader()
        for url in (BASE + "?ref=main", BASE + "/somewhere", BASE.replace("https", "http"),
                    BASE.replace("api.github.com", "user@api.github.com"), BASE + "/git/blobs/not-hex"):
            with self.assertRaises(ValueError):
                get(url, 8)
        connect.assert_not_called()

    @patch("http.client.HTTPSConnection")
    def test_redirect_not_followed(self, connect):
        connection = connect.return_value
        r = self.response(status=302, headers={"Location": "https://other.invalid/"})
        connection.getresponse.return_value = r
        self.assertEqual(public_registry_reader()(BASE, 8).status, 302)
        connection.request.assert_called_once()
        r.read1.assert_not_called()

    @patch("http.client.HTTPSConnection")
    def test_status_and_length_never_overread(self, connect):
        connection = connect.return_value
        read = public_registry_reader()
        for r in (self.response(headers={"Content-Length":"40"}),
                  self.response(headers={"Content-Length":"1"}),
                  self.response(data=b"1234567890"),
                  self.response(headers={"Content-Encoding":"gzip"})):
            connection.getresponse.return_value = r
            with self.assertRaises(ValueError):
                read(BASE, 8)
        self.assertEqual(connection.close.call_count, 4)

    @patch("http.client.HTTPSConnection")
    def test_actions_fixed_shape_and_native_pagination(self, connect):
        connection = connect.return_value
        connection.getresponse.return_value = self.response(headers={"Link": "<next>; rel=next"})
        url = BASE + "/actions/runs/123/attempts/2/jobs?per_page=100"
        self.assertEqual(public_actions_reader()(url, 8).link, "<next>; rel=next")
        args, kwargs = connection.request.call_args
        self.assertEqual(args, ("GET", "/repos/gbcdby/boardroom/actions/runs/123/attempts/2/jobs?per_page=100"))
        self.assertFalse({"authorization", "cookie"} & {k.lower() for k in kwargs["headers"]})

    @patch("http.client.HTTPSConnection")
    def test_actions_never_downloads_artifacts_or_cross_reads(self, connect):
        read = public_actions_reader()
        for tail in ("/git/ref/heads/main", "/actions/runs/12/attempts/3/jobs",
                     "/actions/runs/12/attempts/3/jobs?per_page=100&page=2",
                     "/actions/artifacts", "/actions/artifacts/12/zip",
                     "/actions/artifacts/12?download=1"):
            with self.assertRaises(ValueError):
                read(BASE + tail, 8)
        connect.assert_not_called()

    @patch("http.client.HTTPSConnection")
    def test_exhausted_shared_budget(self, connect):
        with self.assertRaisesRegex(ValueError, "budget"):
            public_registry_reader(budget=0)(BASE, 8)
        connect.assert_not_called()


if __name__ == "__main__":
    unittest.main(verbosity=2)
