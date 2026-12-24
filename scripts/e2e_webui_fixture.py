"""Exact identity accounting for messages written by the synthetic WebUI fixture.

Never infer expected IDs from the DOM or a later snapshot under test.
"""
def record_fixture_message_id(ids, dto, group_id):
    assert dto["groupId"] == group_id, "fixture message returned for wrong group"
    message_id = dto["id"]
    assert isinstance(message_id, str) and message_id, "missing fixture message ID"
    assert message_id not in ids, "duplicate fixture message ID"
    ids.append(message_id)


def expected_fixture_message_ids(ids, expected_count):
    assert len(ids) == expected_count, "unexpected fixture message count"
    assert all(isinstance(item, str) and item for item in ids), "invalid fixture message ID"
    assert len(set(ids)) == expected_count, "duplicate fixture message IDs"
    return sorted(ids)
