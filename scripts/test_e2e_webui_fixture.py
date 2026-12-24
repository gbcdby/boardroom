"""Pure fixture identity contracts; no browser, DB, network or engine."""
import unittest
from e2e_webui_fixture import record_fixture_message_id, expected_fixture_message_ids


class FixtureMessageIdentityTests(unittest.TestCase):
    def test_seed_then_workbench_message(self):
        ids = []
        record_fixture_message_id(ids, {"id": "seed-b", "groupId": "b"}, "b")
        record_fixture_message_id(ids, {"id": "seed-a", "groupId": "a"}, "a")
        self.assertEqual(expected_fixture_message_ids(ids, 2), ["seed-a", "seed-b"])
        record_fixture_message_id(ids, {"id": "workbench-a", "groupId": "a"}, "a")
        self.assertEqual(expected_fixture_message_ids(ids, 3), ["seed-a", "seed-b", "workbench-a"])
        with self.assertRaises(AssertionError):
            expected_fixture_message_ids(ids, 2)

    def test_invalid_returned_identity_cannot_enter_fixture(self):
        ids = ["seed"]
        for dto in ({"id": "other", "groupId": "foreign"}, {"id": "seed", "groupId": "a"}, {"id": "", "groupId": "a"}):
            with self.assertRaises(AssertionError):
                record_fixture_message_id(ids, dto, "a")
            self.assertEqual(ids, ["seed"])

    def test_missing_duplicate_or_invalid_expected_ids_rejected(self):
        for ids in (["one", "two"], ["one", "two", "two"], ["one", "two", ""], ["one", "two", None]):
            with self.assertRaises(AssertionError):
                expected_fixture_message_ids(ids, 3)


if __name__ == "__main__":
    unittest.main()
