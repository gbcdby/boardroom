import { digestJson } from "../storage/maintenance/canonical.ts";

/** 冻结列契约里出现的全部 SQLite 声明类型；DDL 生成不得接受其他类型。 */
export const V25_ADD_COLUMN_TYPES = Object.freeze(["BIGINT", "INTEGER", "TEXT"] as const);
export type V25AddColumnType = typeof V25_ADD_COLUMN_TYPES[number];

/** 标识符白名单：非空、无 NUL/控制字符、无 SQL 注入相关字符、不过长。 */
function validateIdentifier(value: string, subject: string): void {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) throw new Error(`invalid_${subject}`);
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error(`invalid_${subject}`);
  if (/[;'"\-\/]/.test(value)) throw new Error(`invalid_${subject}`);
}

function quote(identifier: string): string { return `"${identifier.replaceAll('"', '""')}"`; }

/**
 * 由冻结列契约派生的 add-column 确定性 DDL。
 * 只接受白名单类型与合法标识符，输出单条 ALTER TABLE ... ADD COLUMN，不含分号/注释。
 * 不执行 SQL、不接触连接；执行权限仍由受信维护命令持有。
 */
export function buildV25AddColumnDdl(input: {
  readonly table: string;
  readonly name: string;
  readonly declaredType: string;
}) {
  validateIdentifier(input.table, "table");
  validateIdentifier(input.name, "column");
  if (!(V25_ADD_COLUMN_TYPES as readonly string[]).includes(input.declaredType))
    throw new Error("invalid_declared_type");
  const sql = `ALTER TABLE ${quote(input.table)} ADD COLUMN ${quote(input.name)} ${input.declaredType}`;
  if (/;|--|\/\*/.test(sql)) throw new Error("unsafe_ddl");
  const body = Object.freeze({
    contract: "m2-v25-add-column-ddl/r1" as const,
    table: input.table, name: input.name, declaredType: input.declaredType, sql,
  });
  return Object.freeze({ body, digest: digestJson(body) });
}
