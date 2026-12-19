import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import resource_browser_preview_reports as target

PAIR = {"commit": "a" * 40, "tree": "b" * 40}


class Reports(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.root = Path(workspace.name)
        self.output = self.root / ".agent-output"
        common = {"status": "PASS", "databaseDriver": "postgres", "fixture": {"driver": "postgres"}}
        self.scenarios = [{
            "status": "PASS", "historyCount": size, "fixture": {"engine": "postgres"},
            "rounds": [{"status": "PASS", "webDom": {"elapsedMs": 4.0 + i, "documentVisibility": "visible"}} for i in range(6)],
            "cleanup": dict(schemaDropped=True, temporaryDirectoryRemoved=True, serverClosed=True,
                            clientSessionsTerminated=3),
        } for size in (1000, 10000)]
        for name in target.REPORTS:
            self.write(name, common)
        self.write("resource-web-e2e/report.json", common | {"candidate": PAIR, "candidateAfter": PAIR})
        self.write("decision-web-e2e/report.json", common | {"candidate": PAIR})
        self.write("mcp-catalog-web-e2e/report.json", common | PAIR)
        self.write(target.REPORTS[-1], common | PAIR | {"engine": "postgres", "scenarios": self.scenarios})
        for name, value in zip(target.LOAD, self.scenarios):
            self.write(name, value)
        for name in target.CAPTURES:
            path = self.output / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"\x89PNG\r\n\x1a\nsynthetic" if name.endswith(".png") else b"PK\x03\x04synthetic")

    def write(self, name, value):
        path = self.output / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value))

    def test_exact_reports_and_asset_manifest(self):
        hydrated = target.read_exact_reports(self.root, PAIR)
        self.assertEqual(target.require_manifest(hydrated).keys(), target.EXPECTED_FILES)
        self.assertEqual(len(target.REPORTS), 11)
        self.assertLess(len(json.dumps(hydrated).encode()), 6500)

    def test_baseline_or_missing_screenshot_are_not_pass(self):
        (self.output / target.SCREENSHOTS[0]).unlink()
        with self.assertRaises(OSError):
            target.read_exact_reports(self.root, PAIR)
        self.write("webui-e2e/report.json", {"status": "CAPTURED_BASELINE"})
        with self.assertRaisesRegex(ValueError, "not PASS"):
            target.read_exact_reports(self.root, PAIR)

    def test_real_dom_and_clean_pg_are_mandatory(self):
        for field in ("webDom", "cleanup", "engine"):
            modified = copy.deepcopy(self.scenarios[1])
            if field=="webDom":
                modified["rounds"][0]["webDom"]={"status":"NOT_RUN"}
            elif field=="cleanup":
                modified["cleanup"]["schemaDropped"]=False
            else:
                modified["fixture"]["engine"]="sqlite"
            self.write(target.LOAD[1], modified)
            with self.subTest(field=field), self.assertRaises(ValueError):
                target.read_exact_reports(self.root, PAIR)


if __name__ == "__main__":
    unittest.main(verbosity=2)
