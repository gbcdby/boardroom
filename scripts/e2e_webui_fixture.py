"""Exact per-group identity accounting for synthetic WebUI fixture writes.

Never infer expected IDs from the DOM or a later snapshot under test.
"""

def _all_ids(ids_by_group):
    assert isinstance(ids_by_group, dict) and ids_by_group, "missing fixture groups"
    assert all(isinstance(group, str) and group and isinstance(ids, list)
               for group, ids in ids_by_group.items()), "invalid fixture groups"
    all_ids = [item for ids in ids_by_group.values() for item in ids]
    assert all(isinstance(item, str) and item for item in all_ids), "invalid fixture message ID"
    assert len(set(all_ids)) == len(all_ids), "duplicate fixture message IDs"
    return all_ids


def record_fixture_message_id(ids_by_group, dto, group_id):
    ids = _all_ids(ids_by_group)
    assert group_id in ids_by_group, "unknown fixture group"
    assert dto["groupId"] == group_id, "fixture message returned for wrong group"
    message_id = dto["id"]
    assert isinstance(message_id, str) and message_id, "missing fixture message ID"
    assert message_id not in ids, "duplicate fixture message ID"
    ids_by_group[group_id].append(message_id)


def expected_fixture_message_ids(ids_by_group, expected_count, group_id=None):
    ids = _all_ids(ids_by_group)
    if group_id is not None:
        assert group_id in ids_by_group, "unknown fixture group"
        ids = ids_by_group[group_id]
    assert len(ids) == expected_count, "unexpected fixture message count"
    return sorted(ids)
