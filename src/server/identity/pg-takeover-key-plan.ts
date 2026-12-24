// #367 PG-EV r2 / #385: pure catalog intent and comparison ONLY.
// Neither an "exact" comparison nor the matrix outcome establishes source
// authority, catalog completeness, an actual A receipt, or permission to write.
import catalog from "./internal/m2-durable-catalog.json" with { type:"json" };

const SOURCE_SHA256 = "8e1560d3043a19affb53cb080a094eddf205f4d25d79e2d1bb0930b2e3c42c5e";
const unresolved = "unresolved" as const;
// Snapshot the committed static input; do not expose the imported JSON object.
const frozenSource=structuredClone(catalog);

/** Frozen source is intent only. Missing PG declarations stay null; no defaults inferred. */
export function pgCatalogIntent() {
  const columns = Object.entries(frozenSource.columns).flatMap(([table, rows]) =>
    rows.map(row => ({
      id: `${table}.${row.name}`, table, name:row.name,
      ordinalIntent:row.ordinal, primaryOrdinalIntent:row.primaryKeyOrdinal,
      typeNameIntent:row.pgType, typeOidIntent:row.pgOid, collationIntent:row.pgCollation,
      nullableIntent:row.nullable, defaultExpressionIntent:row.defaultExpression,
      // Source has no independently approved PG typmod/default/collation/version
      // binding, and several legacy external columns lack even a PG type name.
      binding:unresolved,
    })));
  const primaryKeys = frozenSource.keys.filter(row=>row.primaryKey.length>0).map(row=>({
    id:`${row.table}:PRIMARY`, table:row.table, columns:[...row.primaryKey], binding:unresolved,
  }));
  const uniqueKeys = frozenSource.keys.flatMap(row=>row.uniqueKeys.filter(key=>!key.partial).map(key=>({
    id:`${row.table}:${key.name}`, table:row.table, name:key.name, columns:[...key.columns],
    semanticsIntent:{
      accessMethod:"btree", unique:true, partial:false, expression:false, include:false,
      immediate:true, deferrable:key.deferrable, nullsNotDistinct:false,
      descending:false, nullsFirst:false,
    },
    // Exact pg_opclass/pg_opfamily/equality operators, actual collation and
    // constraint/name dependency policy require separate reviewed PG binding.
    binding:unresolved,
  })));
  const foreignKeys = frozenSource.keys.flatMap(row=>row.foreignKeys.map(fk=>({
    table:row.table, columns:[...fk.columns], targetTable:fk.targetTable, targetColumns:[...fk.targetColumns],
    // FK match/actions/deferral/validation/equality/RI topology not in source.
    binding:unresolved,
  })));
  const partialIndexes = frozenSource.keys.flatMap(row=>row.indexes.map(index=>({
    table:row.table, name:index.name, columns:[...index.columns], unique:index.unique,
    predicateIntent:{...index.predicate},
    // Not a parsed PG expression or verified partial uniqueness.
    binding:unresolved,
  })));
  return { schema:"boardroom-pg-catalog-intent/r1", sourceSha256:SOURCE_SHA256,
    columns, primaryKeys, uniqueKeys, foreignKeys, partialIndexes };
}

/** Current fixed policy cannot authorize any real key-only classification. */
export function inspectCurrentPgPolicy() {
  const intent = pgCatalogIntent();
  return {
    status:"BLOCKED_UNRESOLVED_POLICY" as const, executable:false as const,
    unresolvedCounts:{columns:intent.columns.length,primaryKeys:intent.primaryKeys.length,
      uniqueKeys:intent.uniqueKeys.length,foreignKeys:intent.foreignKeys.length,partialIndexes:intent.partialIndexes.length},
    p1ForeignKeyComplete:false as const, terminal:null,
  };
}

// Comparison types represent *already independently bound* expected and actual
// observations for a single transaction. They do not create such evidence.
type PgCollation =
  | Readonly<{kind:"none"; oid:"0"}>
  | Readonly<{kind:"named"; oid:string; qualifiedName:string; provider:string; locale:string;
      deterministic:true; storedVersion:string|null; actualVersion:string|null}>;

export type PgColumnFact = Readonly<{
  tableOid:string; attnum:number; name:string; typeOid:string; typeName:string; typmod:number;
  collation:PgCollation; nullable:boolean; dropped:false; generated:""; identity:"";
  defaultExpression:string|null;
}>;

type PgKeyColumn = Readonly<{
  attnum:number; typeOid:string; collation:PgCollation;
  opclass:string; opclassOid:string; opfamily:string; opfamilyOid:string;
  equalityOperator:string; equalityOperatorOid:string; equalityLeftTypeOid:string; equalityRightTypeOid:string;
  descending:false; nullsFirst:false;
}>;

export type PgKeyFact = Readonly<{
  tableOid:string; schemaOid:string; name:string; accessMethod:string; accessMethodOid:string;
  unique:true; primary:false; deferrable:false; valid:true; ready:true; live:true; immediate:true; checkXmin:false;
  nullsNotDistinct:false; keyCount:number; attributeCount:number;
  predicate:null; expressions:null; dependency:"none";
  columns:readonly PgKeyColumn[];
}>;

type ColumnObservation =
  | Readonly<{kind:"observed"; fact:PgColumnFact}>
  | Readonly<{kind:"missing"; catalogComplete:boolean;
      request:Readonly<{tableOid:string;name:string;attnum:number}>}>;

type KeyObservation = Readonly<{
  // Complete tuple scan belongs to this relation and ordered tuple; index
  // name collision check belongs to this same schema namespace and name.
  request:Readonly<{tableOid:string;schemaOid:string;name:string;attnums:readonly number[]}>;
  catalogComplete:boolean; nameCollision:boolean;
  // The upstream catalog observer must supply ALL candidates for the tuple
  // including wrong/reversed/partial candidates; omission is not absence.
  candidates:readonly PgKeyFact[];
}>;

const pgTypes = new Map([["25","pg_catalog.text"],["20","pg_catalog.int8"],["23","pg_catalog.int4"]]);
const oid = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,9}$/.test(value) && Number(value)<=4294967295;
const name = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z_][a-zA-Z_0-9]{0,62}$/.test(value);
const qualifiedName = (value: unknown): value is string =>
  typeof value === "string" && /^pg_catalog\.[A-Za-z_][A-Za-z_0-9]{0,62}$/.test(value);
const attnum = (value: unknown): value is number =>
  typeof value==="number" && Number.isInteger(value) && value>0 && value<=32767;

function validCollation(value: PgCollation): boolean {
  if (!value || typeof value!=="object") return false;
  if (value.kind==="none") return value.oid==="0";
  if (value.kind!=="named" || !oid(value.oid) || !qualifiedName(value.qualifiedName) ||
      value.deterministic!==true || typeof value.locale!=="string" || !value.locale.length ||
      !["c","i"].includes(value.provider)) return false;
  if (value.qualifiedName==="pg_catalog.C" || value.qualifiedName==="pg_catalog.POSIX")
    return value.provider==="c" && value.storedVersion===null && value.actualVersion===null &&
      ((value.qualifiedName==="pg_catalog.C" && value.locale==="C") ||
       (value.qualifiedName==="pg_catalog.POSIX" && value.locale==="POSIX"));
  return typeof value.storedVersion==="string" && value.storedVersion.length>0 &&
    value.storedVersion===value.actualVersion;
}

function sameCollation(expected:PgCollation, observed:PgCollation):boolean {
  if (!validCollation(expected) || !validCollation(observed) || expected.kind!==observed.kind ||
      expected.oid!==observed.oid) return false;
  if (expected.kind==="none" || observed.kind==="none") return true;
  return expected.qualifiedName===observed.qualifiedName && expected.provider===observed.provider &&
    expected.locale===observed.locale && expected.deterministic===observed.deterministic &&
    expected.storedVersion===observed.storedVersion && expected.actualVersion===observed.actualVersion;
}

function validColumn(fact: PgColumnFact): boolean {
  return !!fact && oid(fact.tableOid) && attnum(fact.attnum) && name(fact.name) &&
    pgTypes.has(fact.typeOid) && fact.typeName===pgTypes.get(fact.typeOid) &&
    // Initial policy supports only unmodified built-in text/int4/int8.
    fact.typmod===-1 && validCollation(fact.collation) &&
    (fact.typeOid==="25" ? fact.collation.kind==="named" : fact.collation.kind==="none") &&
    typeof fact.nullable==="boolean" && fact.dropped===false && fact.generated==="" &&
    fact.identity==="" && fact.defaultExpression===null;
}

export function comparePgColumn(expected:PgColumnFact, observation:ColumnObservation):"exact"|"missing"|"reject" {
  if (!validColumn(expected) || !observation) return "reject";
  if (observation.kind==="missing") {
    const request=observation.request;
    return observation.catalogComplete===true && !!request &&
      request.tableOid===expected.tableOid && request.name===expected.name &&
      request.attnum===expected.attnum ? "missing" : "reject";
  }
  if (observation.kind!=="observed" || !validColumn(observation.fact)) return "reject";
  const actual=observation.fact;
  return expected.tableOid===actual.tableOid && expected.attnum===actual.attnum &&
    expected.name===actual.name && expected.typeOid===actual.typeOid && expected.typeName===actual.typeName &&
    expected.typmod===actual.typmod && expected.nullable===actual.nullable &&
    sameCollation(expected.collation,actual.collation) ? "exact" : "reject";
}

function validKeyColumn(column:PgKeyColumn):boolean {
  return !!column && attnum(column.attnum) && pgTypes.has(column.typeOid) &&
    validCollation(column.collation) &&
    (column.typeOid==="25" ? column.collation.kind==="named" : column.collation.kind==="none") &&
    qualifiedName(column.opclass) && oid(column.opclassOid) &&
    qualifiedName(column.opfamily) && oid(column.opfamilyOid) &&
    column.equalityOperator==="pg_catalog.=" && oid(column.equalityOperatorOid) &&
    column.equalityLeftTypeOid===column.typeOid && column.equalityRightTypeOid===column.typeOid &&
    column.descending===false && column.nullsFirst===false;
}

function validKey(fact:PgKeyFact):boolean {
  return !!fact && oid(fact.tableOid) && oid(fact.schemaOid) && name(fact.name) &&
    fact.accessMethod==="btree" && oid(fact.accessMethodOid) &&
    fact.unique===true && fact.primary===false && fact.deferrable===false && fact.valid===true && fact.ready===true && fact.live===true &&
    fact.immediate===true && fact.checkXmin===false && fact.nullsNotDistinct===false &&
    fact.predicate===null && fact.expressions===null && fact.dependency==="none" &&
    Array.isArray(fact.columns) && fact.columns.length>0 && fact.columns.length<=32 &&
    fact.keyCount===fact.columns.length && fact.attributeCount===fact.columns.length &&
    Array.from(fact.columns).every(validKeyColumn) && new Set(fact.columns.map(column=>column.attnum)).size===fact.columns.length;
}

function sameKeyColumn(expected:PgKeyColumn, observed:PgKeyColumn):boolean {
  return expected.attnum===observed.attnum && expected.typeOid===observed.typeOid &&
    sameCollation(expected.collation,observed.collation) && expected.opclass===observed.opclass &&
    expected.opclassOid===observed.opclassOid && expected.opfamily===observed.opfamily &&
    expected.opfamilyOid===observed.opfamilyOid && expected.equalityOperator===observed.equalityOperator &&
    expected.equalityOperatorOid===observed.equalityOperatorOid &&
    expected.equalityLeftTypeOid===observed.equalityLeftTypeOid &&
    expected.equalityRightTypeOid===observed.equalityRightTypeOid &&
    expected.descending===observed.descending && expected.nullsFirst===observed.nullsFirst;
}

/** Do not call this comparison with a source-unbound target or incomplete candidate set. */
export function comparePgKey(expected:PgKeyFact, observation:KeyObservation):"exact"|"safe-missing"|"reject" {
  if (!validKey(expected) || !observation || observation.catalogComplete!==true ||
      observation.nameCollision!==false || !Array.isArray(observation.candidates)) return "reject";
  const request=observation.request;
  if (!request || request.tableOid!==expected.tableOid || request.schemaOid!==expected.schemaOid ||
      request.name!==expected.name || !Array.isArray(request.attnums) || request.attnums.length!==expected.keyCount ||
      !expected.columns.every((column,index)=>request.attnums[index]===column.attnum)) return "reject";
  if (observation.candidates.length===0) return "safe-missing";
  if (observation.candidates.length!==1) return "reject";
  const actual=observation.candidates[0];
  if (!actual || !validKey(actual)) return "reject";
  // Name can differ only because both sides explicitly declare no dependency on
  // constraint/index identity. A name collision is a separate hard rejection.
  return expected.tableOid===actual.tableOid && expected.schemaOid===actual.schemaOid && expected.accessMethodOid===actual.accessMethodOid &&
    expected.keyCount===actual.keyCount &&
    expected.columns.every((column,index)=> {
      const other=actual.columns[index];
      return other!==undefined && sameKeyColumn(column,other);
    }) ? "exact" : "reject";
}

type ColumnStatus="exact"|"missing"|"reject";
type KeyStatus="exact"|"safe-missing"|"reject";
type FactRow<T>= {id:string;status:T};
export type PgKeyOnlyFacts = {
  context: {backend:"postgres";phase:string;protocol:number;terminal:null;sealed:boolean;
    actualA:"verified"|"unknown";closedAuthority:"verified"|"unknown"};
  columns:FactRow<ColumnStatus>[];
  primaryKeys:FactRow<KeyStatus>[];
  keys:FactRow<KeyStatus>[];
};

function exactRows<T extends string>(expected: readonly {id:string}[], rows: readonly FactRow<T>[], states:readonly T[]):boolean {
  if (!Array.isArray(rows) || rows.length!==expected.length) return false;
  const allowed=new Set(expected.map(row=>row.id));
  const seen=new Set<string>();
  for (const row of rows) {
    if (!row || !allowed.has(row.id) || seen.has(row.id) || !states.includes(row.status)) return false;
    seen.add(row.id);
  }
  return seen.size===allowed.size;
}

type Outcome="NO_OP"|"REPAIR_PLAN"|"BLOCKED_FULL_A"|"REJECT";
const result=(outcome:Outcome,missingKeyIds:readonly string[]=[])=>({
  outcome, missingKeyIds:[...missingKeyIds], executable:false as const,
  p1ForeignKeyComplete:false as const, terminal:null,
});

/**
 * Pure four-case decision matrix for already verified facts; no executable SQL,
 * public command routing, or source proof. Production fixed intent remains
 * BLOCKED_UNRESOLVED_POLICY until a versioned reviewed target binding/collector.
 */
export function classifyPgKeyOnlyMatrix(facts:PgKeyOnlyFacts) {
  const intent=pgCatalogIntent();
  if (!facts || !facts.context || !exactRows(intent.columns,facts.columns,["exact","missing","reject"]) ||
      !exactRows(intent.primaryKeys,facts.primaryKeys,["exact","safe-missing","reject"]) ||
      !exactRows(intent.uniqueKeys,facts.keys,["exact","safe-missing","reject"])) return result("REJECT");
  const {context}=facts;
  if (context.backend!=="postgres" || context.terminal!==null) return result("REJECT");
  // A missing or uncertain primary constraint cannot be repaired as a mere
  // unique index. This conservative rejection takes precedence over the
  // missing-column BLOCKED_FULL_A signal when BOTH are incomplete. It does
  // not authorize anything; a separately reviewed full A/constraint route
  // is required. Only missing columns with otherwise exact primary evidence
  // can return the more specific BLOCKED_FULL_A result.
  if (facts.columns.some(row=>row.status==="reject") || facts.keys.some(row=>row.status==="reject") ||
      facts.primaryKeys.some(row=>row.status!=="exact")) return result("REJECT");
  if (facts.columns.some(row=>row.status==="missing")) return result("BLOCKED_FULL_A");
  // Missing columns can only direct the caller back to a separate A route.
  // Both positive matrix branches require the genuine post-A predecessor.
  if (context.phase!=="s2_profile_committed" || context.protocol!==2 || context.sealed!==true ||
      context.actualA!=="verified" || context.closedAuthority!=="verified") return result("REJECT");
  const missingSet=new Set(facts.keys.filter(row=>row.status==="safe-missing").map(row=>row.id));
  const missing=intent.uniqueKeys.filter(row=>missingSet.has(row.id)).map(row=>row.id);
  return missing.length ? result("REPAIR_PLAN",missing) : result("NO_OP");
}
