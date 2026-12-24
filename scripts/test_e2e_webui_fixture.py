"""Pure fixture identity contracts; no browser, DB, network or engine."""
import ast
from pathlib import Path
import unittest
from unittest.mock import Mock, call
from e2e_webui_fixture import record_fixture_message_id, expected_fixture_message_ids


class FixtureMessageIdentityTests(unittest.TestCase):
    def test_seed_then_workbench_message(self):
        ids = {"a": [], "b": []}
        record_fixture_message_id(ids, {"id": "seed-b", "groupId": "b"}, "b")
        record_fixture_message_id(ids, {"id": "seed-a", "groupId": "a"}, "a")
        self.assertEqual(expected_fixture_message_ids(ids, 2), ["seed-a", "seed-b"])
        self.assertEqual(expected_fixture_message_ids(ids, 1, "a"), ["seed-a"])
        record_fixture_message_id(ids, {"id": "workbench-a", "groupId": "a"}, "a")
        self.assertEqual(expected_fixture_message_ids(ids, 3), ["seed-a", "seed-b", "workbench-a"])
        self.assertEqual(expected_fixture_message_ids(ids, 2, "a"), ["seed-a", "workbench-a"])
        self.assertEqual(expected_fixture_message_ids(ids, 1, "b"), ["seed-b"])
        with self.assertRaises(AssertionError):
            expected_fixture_message_ids(ids, 2)
        with self.assertRaises(AssertionError):
            expected_fixture_message_ids(ids, 1, "a")

    def test_invalid_returned_identity_cannot_enter_fixture(self):
        ids = {"a": ["seed"], "b": ["seed-b"]}
        for dto, group in (({"id": "other", "groupId": "foreign"}, "a"),
                           ({"id": "other", "groupId": "foreign"}, "foreign"),
                           ({"id": "seed", "groupId": "a"}, "a"),
                           ({"id": "seed-b", "groupId": "a"}, "a"),
                           ({"id": "", "groupId": "a"}, "a")):
            with self.assertRaises(AssertionError):
                record_fixture_message_id(ids, dto, group)
            self.assertEqual(ids, {"a": ["seed"], "b": ["seed-b"]})

    def test_missing_duplicate_or_invalid_expected_ids_rejected(self):
        for ids in ({"a": ["one", "two"]},
                    {"a": ["one", "two"], "b": ["two"]},
                    {"a": ["one", "two", ""]},
                    {"a": ["one", "two", None]},
                    {"a": ["one", "two"], "": ["three"]},
                    {"a": ["one", "two"], "b": "three"},
                    {}):
            with self.assertRaises(AssertionError):
                expected_fixture_message_ids(ids, 3)
        with self.assertRaises(AssertionError):
            expected_fixture_message_ids({"a": ["one"]}, 1, "foreign")
        # A valid selected-group count must not hide invalid/duplicate IDs
        # in another group of the same project fixture.
        with self.assertRaises(AssertionError):
            expected_fixture_message_ids({"a": ["one"], "b": ["one"]}, 1, "a")

    def test_actual_graph_fact_helper_uses_exact_ids_and_project_total(self):
        # Extract the pure interaction helper without importing Playwright or
        # starting real browser/database setup. Verify its exact assertion calls.
        source = Path(__file__).with_name("e2e-webui.py").read_text()
        node = next(item for item in ast.parse(source).body
                    if isinstance(item, ast.FunctionDef) and item.name == "assert_graph_message_facts")
        expect = Mock()
        namespace = {"expect": expect}
        exec(compile(ast.Module(body=[node], type_ignores=[]), "<fixture helper>", "exec"), namespace)
        page = Mock()
        ids = expected_fixture_message_ids({"a": ["seed-a", "workbench-a"], "b": ["seed-b"]}, 2, "a")
        namespace["assert_graph_message_facts"](page, ids, 3)
        self.assertEqual(page.get_by_test_id.call_args_list,
                         [call("p01-message-accessible"), call("p01-message-layer-status")])
        expect.return_value.to_have_count.assert_called_once_with(2)
        expect.return_value.to_contain_text.assert_called_once_with("当前显示 2 条标记 · 项目共 3 条")
        expression = page.wait_for_function.call_args.args[0]
        self.assertIn("el.dataset.messageId", expression)
        self.assertIn("JSON.stringify(ids)", expression)
        self.assertEqual(page.wait_for_function.call_args.kwargs,
                         {"arg": ["seed-a", "workbench-a"], "timeout": 5000})


if __name__ == "__main__":
    unittest.main()
