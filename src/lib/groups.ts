import type { Connection, ConnectionGroup, GroupMember, QueryPreprocessor } from "../types/app";
import type { ResultSet } from "../types/workspace";
import { splitSqlRanges, splitSqlStatements, type StatementRange } from "./sql/splitStatements";

/** Pure helpers for connection groups: preparing a query per member and ordering the results. */

export const PREPROCESSOR_LABEL: Record<QueryPreprocessor["kind"], string> = {
  schema: "Set schema",
  replace: "Replace text",
  prepend: "Run first",
};

export const emptyPreprocessor = (kind: QueryPreprocessor["kind"]): QueryPreprocessor =>
  kind === "schema" ? { kind, schema: "" } : kind === "replace" ? { kind, find: "", replace: "" } : { kind, sql: "" };

export const newMember = (connectionId: string): GroupMember => ({ id: crypto.randomUUID(), connectionId, label: "", preprocessors: [] });

export const emptyGroup = (): ConnectionGroup => ({ id: "", name: "", description: "", members: [] });

/** Connections a group can hold: Kafka has no SQL to run. */
export const canJoinGroup = (connection: Connection) => connection.db_type !== "kafka";

const schemaOf = (member: GroupMember): string => {
  const schema = [...member.preprocessors].reverse().find((p) => p.kind === "schema");
  return schema?.kind === "schema" ? schema.schema.trim() : "";
};

/** Name of the member's result tab. */
export function memberLabel(member: GroupMember, connection: Connection | undefined): string {
  if (member.label.trim()) return member.label.trim();
  const schema = schemaOf(member);
  return `${connection?.name || "Unnamed"}${schema ? ` · ${schema}` : ""}`;
}

/** Schema the editor completes against for this member, if a preprocessor sets one. */
export const memberSchema = schemaOf;

/** "a, b" -> "a", "b"; parts already in double quotes are kept as they are. */
export function searchPathList(schema: string): string {
  return schema
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => (/^".*"$/.test(part) ? part : `"${part.replace(/"/g, '""')}"`))
    .join(", ");
}

/** Why the group cannot run, or null. */
export function groupProblem(group: ConnectionGroup, connections: Connection[]): string | null {
  if (!group.name.trim()) return "Give the group a name.";
  if (group.members.length === 0) return "Add at least one connection.";
  for (const [index, member] of group.members.entries()) {
    const connection = connections.find((c) => c.id === member.connectionId);
    const at = `Connection ${index + 1}`;
    if (!connection) return `${at}: choose a connection.`;
    if (!canJoinGroup(connection)) return `${at}: Kafka connections cannot be in a group.`;
    for (const p of member.preprocessors) {
      if (p.kind === "schema" && !p.schema.trim()) return `${at}: the schema is empty.`;
      if (p.kind === "replace" && !p.find) return `${at}: the text to replace is empty.`;
      if (p.kind === "prepend" && !p.sql.trim()) return `${at}: the statement to run first is empty.`;
    }
  }
  return null;
}

export interface PreparedMember {
  memberId: string;
  label: string;
  /** The member's connection with the overrides of its preprocessors (ClickHouse schema = database). */
  connection: Connection;
  /** What is sent: the hidden statements first, then the query's statements after replacements. */
  statements: string[];
  /** Number of leading statements added by preprocessors; their results are not shown. */
  hidden: number;
  /** The query's statements as written in the editor, one per sent statement after the hidden ones. */
  sources: StatementRange[];
}

const applyReplacements = (sql: string, preprocessors: QueryPreprocessor[]) =>
  preprocessors.reduce((text, p) => (p.kind === "replace" && p.find ? text.split(p.find).join(p.replace) : text), sql);

/** Splits the query with the member's dialect, then applies its preprocessors in order. */
export function prepareMember(member: GroupMember, connection: Connection, text: string): PreparedMember {
  const dialect = connection.db_type;
  const sources = splitSqlRanges(text, dialect);
  let effective = connection;
  const prefix: string[] = [];
  for (const p of member.preprocessors) {
    if (p.kind === "schema" && p.schema.trim()) {
      if (dialect === "clickhouse") effective = { ...effective, database: p.schema.trim() };
      else prefix.push(`set search_path to ${searchPathList(p.schema)}`);
    } else if (p.kind === "prepend") {
      prefix.push(...splitSqlStatements(p.sql, dialect));
    }
  }
  return {
    memberId: member.id,
    label: memberLabel(member, connection),
    connection: effective,
    statements: [...prefix, ...sources.map((range) => applyReplacements(range.text, member.preprocessors))],
    hidden: prefix.length,
    sources,
  };
}

// --- results -------------------------------------------------------------------------------------

/** The statement shown first: the first failed one, else the last. */
export function defaultSetIndex(sets: ResultSet[]): number {
  const failed = sets.findIndex((set) => set.error);
  return failed >= 0 ? failed : Math.max(0, sets.length - 1);
}

interface MemberOutcome {
  sets: ResultSet[];
  error: string | null;
}

/** 0: the shown statement returned rows, 1: failed, 2: no rows. */
export function memberRank(member: MemberOutcome): 0 | 1 | 2 {
  const set = member.sets[defaultSetIndex(member.sets)];
  if (member.error || set?.error) return 1;
  return set?.result && set.result.rows.length > 0 ? 0 : 2;
}

/** Members with rows first, then failures, then those without rows; group order within each. */
export function orderMembers<T extends MemberOutcome>(members: T[]): T[] {
  return members
    .map((member, index) => ({ member, index, rank: memberRank(member) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ member }) => member);
}
