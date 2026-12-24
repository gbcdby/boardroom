-- #511, fresh-only structural ordinal 1. Owned new PostgreSQL target only.
-- Caller owns native transaction, exact allocation/live v18 proof and migration ledger insert.
CREATE ROLE boardroom_fresh_internal_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE SCHEMA boardroom_fresh_internal AUTHORIZATION boardroom_fresh_internal_owner;
REVOKE ALL ON SCHEMA boardroom_fresh_internal FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE boardroom_fresh_internal_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

CREATE TABLE boardroom_fresh_internal.fresh_schema_migrations (
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  sql_sha256 TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT fresh_schema_migrations_pkey PRIMARY KEY(version),
  CONSTRAINT fresh_schema_migrations_version CHECK (version > 0),
  CONSTRAINT fresh_schema_migrations_name CHECK (octet_length(name) BETWEEN 1 AND 128),
  CONSTRAINT fresh_schema_migrations_sha CHECK (octet_length(sql_sha256)=64 AND sql_sha256 ~ '^[0-9a-f]{64}$')
);

CREATE TABLE boardroom_fresh_internal.fresh_installation_gate (
  singleton INTEGER NOT NULL,
  format_version INTEGER NOT NULL,
  installation_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  allocation_generation BIGINT NOT NULL,
  request_digest TEXT NOT NULL,
  allocation_proof_digest TEXT NOT NULL,
  reservation_digest TEXT NOT NULL,
  database_instance_id TEXT NOT NULL,
  target_ref_digest TEXT NOT NULL,
  root_receipt_digest TEXT NOT NULL,
  common_manifest_digest TEXT NOT NULL,
  fresh_manifest_digest TEXT NOT NULL,
  prepared_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL,
  owner TEXT,
  provenance_contract TEXT,
  provenance_payload TEXT,
  provenance_bytes INTEGER,
  provenance_digest TEXT,
  committed_at TIMESTAMPTZ,
  cancel_fence_digest TEXT,
  cancelled_at TIMESTAMPTZ,
  CONSTRAINT fresh_installation_gate_pkey PRIMARY KEY(singleton),
  CONSTRAINT fresh_installation_gate_singleton CHECK (singleton=1),
  CONSTRAINT fresh_installation_gate_format CHECK (format_version=1),
  CONSTRAINT fresh_installation_gate_installation_unique UNIQUE(installation_id),
  CONSTRAINT fresh_installation_gate_request_unique UNIQUE(request_id),
  CONSTRAINT fresh_installation_gate_target_unique UNIQUE(target_ref_digest),
  CONSTRAINT fresh_installation_gate_database_fk FOREIGN KEY(database_instance_id)
    REFERENCES boardroom_fresh.storage_maintenance(database_instance_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fresh_installation_gate_installation_id CHECK (octet_length(installation_id)=32 AND installation_id ~ '^[0-9a-f]{32}$'),
  CONSTRAINT fresh_installation_gate_request_id CHECK (octet_length(request_id) BETWEEN 1 AND 128 AND request_id ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$'),
  CONSTRAINT fresh_installation_gate_generation CHECK (allocation_generation>0),
  CONSTRAINT fresh_installation_gate_database_id CHECK (octet_length(database_instance_id)=32 AND database_instance_id ~ '^[0-9a-f]{32}$'),
  CONSTRAINT fresh_installation_gate_request_digest CHECK (octet_length(request_digest)=64 AND request_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT fresh_installation_gate_allocation_digest CHECK (octet_length(allocation_proof_digest)=64 AND allocation_proof_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT fresh_installation_gate_reservation_digest CHECK (octet_length(reservation_digest)=64 AND reservation_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT fresh_installation_gate_target_digest CHECK (octet_length(target_ref_digest)=64 AND target_ref_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT fresh_installation_gate_root_digest CHECK (octet_length(root_receipt_digest)=64 AND root_receipt_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT fresh_installation_gate_common_digest CHECK (octet_length(common_manifest_digest)=64 AND common_manifest_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT fresh_installation_gate_fresh_digest CHECK (octet_length(fresh_manifest_digest)=64 AND fresh_manifest_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT fresh_installation_gate_state CHECK (state IN ('prepared','committed','cancelled')),
  CONSTRAINT fresh_installation_gate_state_shape CHECK (
    (state='prepared' AND owner IS NULL AND provenance_contract IS NULL AND provenance_payload IS NULL
      AND provenance_bytes IS NULL AND provenance_digest IS NULL AND committed_at IS NULL
      AND cancel_fence_digest IS NULL AND cancelled_at IS NULL)
    OR
    (state='committed' AND owner IS NOT NULL AND owner='fresh-profile'
      AND provenance_contract IS NOT NULL AND provenance_contract='FreshInstallProvenance/r1'
      AND provenance_payload IS NOT NULL AND provenance_bytes IS NOT NULL
      AND provenance_bytes BETWEEN 1 AND 262144 AND provenance_bytes=octet_length(provenance_payload)
      AND provenance_digest IS NOT NULL AND octet_length(provenance_digest)=64 AND provenance_digest ~ '^[0-9a-f]{64}$'
      AND provenance_digest=encode(sha256(convert_to(provenance_payload,'UTF8')),'hex')
      AND committed_at IS NOT NULL AND cancel_fence_digest IS NULL AND cancelled_at IS NULL)
    OR
    (state='cancelled' AND owner IS NULL AND provenance_contract IS NULL AND provenance_payload IS NULL
      AND provenance_bytes IS NULL AND provenance_digest IS NULL AND committed_at IS NULL
      AND cancel_fence_digest IS NOT NULL AND octet_length(cancel_fence_digest)=64
      AND cancel_fence_digest ~ '^[0-9a-f]{64}$' AND cancelled_at IS NOT NULL)
  )
);

CREATE FUNCTION boardroom_fresh_internal.fresh_installation_gate_transition_guard() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $fresh_gate$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state IS DISTINCT FROM 'prepared' THEN
      RAISE EXCEPTION 'BR_FRESH_GATE_INITIAL_STATE' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.state IS DISTINCT FROM 'prepared' OR NEW.state NOT IN ('committed','cancelled')
      OR ROW(NEW.singleton,NEW.format_version,NEW.installation_id,NEW.request_id,NEW.allocation_generation,
             NEW.request_digest,NEW.allocation_proof_digest,NEW.reservation_digest,NEW.database_instance_id,
             NEW.target_ref_digest,NEW.root_receipt_digest,NEW.common_manifest_digest,NEW.fresh_manifest_digest,NEW.prepared_at)
         IS DISTINCT FROM
         ROW(OLD.singleton,OLD.format_version,OLD.installation_id,OLD.request_id,OLD.allocation_generation,
             OLD.request_digest,OLD.allocation_proof_digest,OLD.reservation_digest,OLD.database_instance_id,
             OLD.target_ref_digest,OLD.root_receipt_digest,OLD.common_manifest_digest,OLD.fresh_manifest_digest,OLD.prepared_at) THEN
      RAISE EXCEPTION 'BR_FRESH_GATE_TRANSITION' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'BR_FRESH_GATE_TRANSITION' USING ERRCODE='23514';
END;
$fresh_gate$;
CREATE FUNCTION boardroom_fresh_internal.fresh_immutable_structure_guard() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $fresh_immutable$
BEGIN
  RAISE EXCEPTION 'BR_FRESH_IMMUTABLE_STRUCTURE' USING ERRCODE='23514';
END;
$fresh_immutable$;

CREATE TRIGGER fresh_installation_gate_transition
  BEFORE INSERT OR UPDATE ON boardroom_fresh_internal.fresh_installation_gate
  FOR EACH ROW EXECUTE FUNCTION boardroom_fresh_internal.fresh_installation_gate_transition_guard();
CREATE TRIGGER fresh_installation_gate_no_delete
  BEFORE DELETE OR TRUNCATE ON boardroom_fresh_internal.fresh_installation_gate
  FOR EACH STATEMENT EXECUTE FUNCTION boardroom_fresh_internal.fresh_immutable_structure_guard();
CREATE TRIGGER fresh_schema_migrations_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON boardroom_fresh_internal.fresh_schema_migrations
  FOR EACH STATEMENT EXECUTE FUNCTION boardroom_fresh_internal.fresh_immutable_structure_guard();

ALTER TABLE boardroom_fresh_internal.fresh_schema_migrations OWNER TO boardroom_fresh_internal_owner;
ALTER TABLE boardroom_fresh_internal.fresh_installation_gate OWNER TO boardroom_fresh_internal_owner;
ALTER FUNCTION boardroom_fresh_internal.fresh_installation_gate_transition_guard() OWNER TO boardroom_fresh_internal_owner;
ALTER FUNCTION boardroom_fresh_internal.fresh_immutable_structure_guard() OWNER TO boardroom_fresh_internal_owner;
REVOKE ALL ON TABLE boardroom_fresh_internal.fresh_schema_migrations, boardroom_fresh_internal.fresh_installation_gate FROM PUBLIC;
REVOKE ALL ON FUNCTION boardroom_fresh_internal.fresh_installation_gate_transition_guard(), boardroom_fresh_internal.fresh_immutable_structure_guard() FROM PUBLIC;
-- No owner, gate, provenance, cancel or activation row; no app login or grant.
