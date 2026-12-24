-- #513 fresh-only ordinal 2. The private native controller owns the transaction,
-- exact predecessor admission, durable intent, catalog verification and ledger row.
-- This source is not an executable migration entrypoint. Never use on ordinary DB.
SET LOCAL search_path = pg_catalog;

ALTER TABLE boardroom_fresh.groups
  ADD CONSTRAINT f4_group_project_unique UNIQUE (id, project_id);
ALTER TABLE boardroom_fresh.members
  ADD CONSTRAINT f4_member_project_agent_unique UNIQUE (id, project_id, agent_id);
ALTER TABLE boardroom_fresh.group_bindings
  ADD CONSTRAINT f4_binding_group_project_fk FOREIGN KEY (group_id, project_id)
    REFERENCES boardroom_fresh.groups(id, project_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  ADD CONSTRAINT f4_binding_member_project_agent_fk FOREIGN KEY (member_id, project_id, agent_id)
    REFERENCES boardroom_fresh.members(id, project_id, agent_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  ADD CONSTRAINT f4_binding_no_legacy CHECK (original_legacy_binding_id IS NULL AND current_attachment_id IS NULL
    AND current_attachment_state IS NULL AND current_compat_binding_revision IS NULL);
ALTER TABLE boardroom_fresh.agent_profiles
  ADD CONSTRAINT f4_profile_no_legacy CHECK (legacy_runtime_id IS NULL AND compat_runtime_revision IS NULL);
ALTER TABLE boardroom_fresh.config_compat_revisions
  ADD CONSTRAINT f4_compat_absent CHECK (false);

ALTER TABLE boardroom_fresh.agent_profile_versions
  ADD CONSTRAINT f4_profile_content_sha CHECK (
    (octet_length(content_json) BETWEEN 1 AND 262144
    AND content_digest = encode(sha256(convert_to(content_json,'UTF8')),'hex')
    AND jsonb_typeof(content_json::jsonb) = 'object') IS TRUE),
  ADD CONSTRAINT f4_profile_role_projection CHECK ((
    (default_role_id IS NULL AND default_role_revision IS NULL
      AND content_json::jsonb->'defaultRoleRef' = 'null'::jsonb)
    OR (default_role_id IS NOT NULL AND default_role_revision IS NOT NULL
      AND content_json::jsonb->'defaultRoleRef' =
        jsonb_build_object('roleTemplateId',default_role_id,'revision',default_role_revision))
    ) IS TRUE),
  ADD CONSTRAINT f4_profile_version_no_legacy CHECK (
    compat_runtime_revision IS NULL AND NOT (content_json::jsonb ? 'legacyCompatibility'));
ALTER TABLE boardroom_fresh.group_binding_config_versions
  ADD CONSTRAINT f4_binding_content_sha CHECK (
    (octet_length(content_json) BETWEEN 1 AND 262144
    AND content_digest = encode(sha256(convert_to(content_json,'UTF8')),'hex')
    AND jsonb_typeof(content_json::jsonb) = 'object') IS TRUE),
  ADD CONSTRAINT f4_binding_role_fk FOREIGN KEY (role_id,role_revision)
    REFERENCES boardroom_fresh.role_template_versions(role_template_id,revision) ON UPDATE RESTRICT ON DELETE RESTRICT,
  ADD CONSTRAINT f4_binding_role_projection CHECK ((
    (role_id IS NULL AND role_revision IS NULL AND content_json::jsonb->'roleRef' = 'null'::jsonb)
    OR (role_id IS NOT NULL AND role_revision IS NOT NULL AND content_json::jsonb->'roleRef' =
      jsonb_build_object('roleTemplateId',role_id,'revision',role_revision))
    ) IS TRUE),
  ADD CONSTRAINT f4_binding_version_no_legacy CHECK ((
    compat_execution_binding_id IS NULL AND compat_binding_revision IS NULL
    AND NOT (content_json::jsonb ? 'currentAdvanced')
    AND jsonb_typeof(content_json::jsonb->'profileOverrides') = 'object'
    AND NOT ((content_json::jsonb->'profileOverrides') ?| ARRAY['legacyTools','legacyPermissionMode'])
    ) IS TRUE);

ALTER TABLE boardroom_fresh.config_mutation_receipts
  ADD COLUMN installation_id TEXT NOT NULL,
  ADD COLUMN intent_json TEXT NOT NULL,
  ADD COLUMN actor_kind TEXT NOT NULL,
  ADD COLUMN actor_id TEXT NOT NULL,
  ADD COLUMN target_kind TEXT NOT NULL,
  ADD COLUMN target_id TEXT NOT NULL,
  ADD CONSTRAINT f4_receipt_installation_fk FOREIGN KEY (installation_id)
    REFERENCES boardroom_fresh_internal.fresh_installation_gate(installation_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  ADD CONSTRAINT f4_receipt_intent_sha CHECK ((
    octet_length(intent_json) BETWEEN 1 AND 262144
    AND command_digest = encode(sha256(convert_to(intent_json,'UTF8')),'hex')
    AND jsonb_typeof(intent_json::jsonb) = 'object'
    AND intent_json::jsonb->'contract' = to_jsonb('FreshConfigIntent/r1'::text)
    AND intent_json::jsonb->'installationId' = to_jsonb(installation_id)
    AND intent_json::jsonb->'mutationId' = to_jsonb(mutation_id)
    AND intent_json::jsonb->'operation' = to_jsonb(operation)
    AND intent_json::jsonb->'actorScope' = actor_scope::jsonb
    AND jsonb_typeof(intent_json::jsonb->'target') = 'object'
    AND octet_length(result_json) BETWEEN 1 AND 262144 AND jsonb_typeof(result_json::jsonb) = 'object'
    ) IS TRUE),
  ADD CONSTRAINT f4_receipt_actor_projection CHECK ((
    actor_kind = 'human' AND octet_length(actor_id) BETWEEN 1 AND 1024
    AND actor_scope::jsonb = jsonb_build_object('actorId',actor_id,'kind',actor_kind,'projectId',NULL::text)
    ) IS TRUE),
  ADD CONSTRAINT f4_receipt_target_result CHECK ((
    octet_length(target_id) BETWEEN 1 AND 1024 AND
    ((operation IN ('profile.create','profile.save') AND target_kind='profile'
      AND target_scope::jsonb = jsonb_build_object('kind','agent','agentId',target_id)
      AND result_profile_agent_id IS NOT NULL AND result_profile_revision IS NOT NULL AND result_profile_digest IS NOT NULL
      AND target_id=result_profile_agent_id
      AND ((operation='profile.create' AND intent_json::jsonb->'target'->>'kind'='new-agent')
        OR (operation='profile.save' AND intent_json::jsonb->'target' = jsonb_build_object('kind','agent','agentId',target_id)))
      AND result_binding_id IS NULL AND result_binding_revision IS NULL AND result_binding_digest IS NULL)
    OR
    (operation IN ('binding.create','binding.save') AND target_kind='binding'
      AND target_scope::jsonb = jsonb_build_object('kind','binding','groupBindingId',target_id)
      AND result_binding_id IS NOT NULL AND result_binding_revision IS NOT NULL AND result_binding_digest IS NOT NULL
      AND target_id=result_binding_id
      AND ((operation='binding.create' AND intent_json::jsonb->'target'->>'kind'='binding-scope')
        OR (operation='binding.save' AND intent_json::jsonb->'target'->>'kind'='binding'
          AND intent_json::jsonb->'target'->'groupBindingId'=to_jsonb(target_id)))
      AND result_profile_agent_id IS NULL AND result_profile_revision IS NULL AND result_profile_digest IS NULL))
    ) IS TRUE),
  ADD CONSTRAINT f4_receipt_profile_result_fk FOREIGN KEY (result_profile_agent_id,result_profile_revision,result_profile_digest)
    REFERENCES boardroom_fresh.agent_profile_versions(agent_id,revision,content_digest) MATCH FULL ON UPDATE RESTRICT ON DELETE RESTRICT,
  ADD CONSTRAINT f4_receipt_binding_result_fk FOREIGN KEY (result_binding_id,result_binding_revision,result_binding_digest)
    REFERENCES boardroom_fresh.group_binding_config_versions(binding_id,revision,content_digest) MATCH FULL ON UPDATE RESTRICT ON DELETE RESTRICT,
  ADD CONSTRAINT f4_receipt_pair_unique UNIQUE (mutation_id,audit_id,operation,command_digest,actor_kind,actor_id,target_kind,target_id);
ALTER TABLE boardroom_fresh.config_mutation_audit
  ADD CONSTRAINT f4_audit_pair_unique UNIQUE (mutation_id,id,operation,command_digest,actor_kind,actor_id,target_kind,target_id);
ALTER TABLE boardroom_fresh.config_mutation_receipts
  ADD CONSTRAINT f4_receipt_audit_pair_fk FOREIGN KEY (mutation_id,audit_id,operation,command_digest,actor_kind,actor_id,target_kind,target_id)
    REFERENCES boardroom_fresh.config_mutation_audit(mutation_id,id,operation,command_digest,actor_kind,actor_id,target_kind,target_id)
    DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE boardroom_fresh.config_mutation_audit
  ADD CONSTRAINT f4_audit_receipt_pair_fk FOREIGN KEY (mutation_id,id,operation,command_digest,actor_kind,actor_id,target_kind,target_id)
    REFERENCES boardroom_fresh.config_mutation_receipts(mutation_id,audit_id,operation,command_digest,actor_kind,actor_id,target_kind,target_id)
    DEFERRABLE INITIALLY DEFERRED;

-- Existing v22 row UPDATE/DELETE guards remain pinned; add missing TRUNCATE
-- guards, plus role historical UPDATE guard. Unreferenced role DELETE remains
-- governed by the existing role deletion policy; referenced DELETE is RESTRICT.
CREATE FUNCTION boardroom_fresh_internal.f4_immutable_guard() RETURNS trigger
  LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $f4_guard$
BEGIN
  RAISE EXCEPTION 'BR_FRESH_CONFIG_IMMUTABLE' USING ERRCODE='23514';
END;
$f4_guard$;
ALTER FUNCTION boardroom_fresh_internal.f4_immutable_guard() OWNER TO boardroom_fresh_internal_owner;
REVOKE ALL ON FUNCTION boardroom_fresh_internal.f4_immutable_guard() FROM PUBLIC;

CREATE TRIGGER f4_profile_versions_no_truncate BEFORE TRUNCATE ON boardroom_fresh.agent_profile_versions
  FOR EACH STATEMENT EXECUTE FUNCTION boardroom_fresh_internal.f4_immutable_guard();
CREATE TRIGGER f4_binding_versions_no_truncate BEFORE TRUNCATE ON boardroom_fresh.group_binding_config_versions
  FOR EACH STATEMENT EXECUTE FUNCTION boardroom_fresh_internal.f4_immutable_guard();
CREATE TRIGGER f4_compat_no_truncate BEFORE TRUNCATE ON boardroom_fresh.config_compat_revisions
  FOR EACH STATEMENT EXECUTE FUNCTION boardroom_fresh_internal.f4_immutable_guard();
CREATE TRIGGER f4_receipts_no_truncate BEFORE TRUNCATE ON boardroom_fresh.config_mutation_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION boardroom_fresh_internal.f4_immutable_guard();
CREATE TRIGGER f4_audit_no_truncate BEFORE TRUNCATE ON boardroom_fresh.config_mutation_audit
  FOR EACH STATEMENT EXECUTE FUNCTION boardroom_fresh_internal.f4_immutable_guard();
CREATE TRIGGER f4_role_versions_no_update BEFORE UPDATE ON boardroom_fresh.role_template_versions
  FOR EACH ROW EXECUTE FUNCTION boardroom_fresh_internal.f4_immutable_guard();
CREATE TRIGGER f4_role_versions_no_truncate BEFORE TRUNCATE ON boardroom_fresh.role_template_versions
  FOR EACH STATEMENT EXECUTE FUNCTION boardroom_fresh_internal.f4_immutable_guard();
