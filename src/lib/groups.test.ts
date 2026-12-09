import { describe, expect, test } from "bun:test";
import type { Connection, ConnectionGroup, GroupMember } from "../types/app";
import type { ResultSet } from "../types/workspace";
import { defaultSetIndex, groupProblem, memberLabel, orderMembers, prepareMember, searchPathList } from "./groups";

const conn = (id: string, db_type: Connection["db_type"] = "postgres"): Connection => ({ id, name: id, host: "h", port: "5432", username: "u", database: "db", db_type, ssl_mode: "require", read_only: true, timeout_secs: 0, env: "", description: "", ssl_root_cert: "", ssl_cert: "", ssl_key: "", use_default_certs: false, target_session_attrs: "any", sasl_mechanism: "scram-sha-512" });
const member = (connectionId: string, preprocessors: GroupMember["preprocessors"] = [], label = ""): GroupMember => ({ id: `m-${connectionId}-${label}`, connectionId, label, preprocessors });

const rowsSet = (rows: number): ResultSet => ({ sql: "select", label: "select", elapsedMs: 1, offset: 0, error: null, result: { columns: [{ name: "a", type: "string" }], rows: Array.from({ length: rows }, () => ["x"]), truncated: false, message: null } });
const failedSet: ResultSet = { sql: "select", label: "select", elapsedMs: 1, offset: 0, result: null, error: { message: "boom", code: "42P01", position: null } };
const doneSet: ResultSet = { sql: "update", label: "update", elapsedMs: 1, offset: 0, error: null, result: { columns: [], rows: [], truncated: false, message: "3 rows affected" } };

describe("prepareMember", () => {
  test("no preprocessors: statements as written, nothing hidden", () => {
    const p = prepareMember(member("a"), conn("a"), "select 1; select 2");
    expect(p.statements).toEqual(["select 1", "select 2"]);
    expect(p.hidden).toBe(0);
    expect(p.sources.map((s) => s.start)).toEqual([0, 10]);
  });

  test("postgres schema becomes a hidden search_path statement", () => {
    const p = prepareMember(member("a", [{ kind: "schema", schema: "shard_1, public" }]), conn("a"), "select * from t");
    expect(p.statements).toEqual(['set search_path to "shard_1", "public"', "select * from t"]);
    expect(p.hidden).toBe(1);
    expect(p.connection.database).toBe("db");
  });

  test("clickhouse schema overrides the database instead", () => {
    const p = prepareMember(member("a", [{ kind: "schema", schema: "analytics" }]), conn("a", "clickhouse"), "select 1");
    expect(p.statements).toEqual(["select 1"]);
    expect(p.hidden).toBe(0);
    expect(p.connection.database).toBe("analytics");
  });

  test("replace applies per statement and keeps the source; prepend statements run first", () => {
    const p = prepareMember(
      member("a", [
        { kind: "prepend", sql: "set statement_timeout = '5s'; set work_mem = '1MB'" },
        { kind: "replace", find: "orders_v1", replace: "orders_v2" },
      ]),
      conn("a"),
      "select * from orders_v1",
    );
    expect(p.statements).toEqual(["set statement_timeout = '5s'", "set work_mem = '1MB'", "select * from orders_v2"]);
    expect(p.hidden).toBe(2);
    expect(p.sources[0].text).toBe("select * from orders_v1");
  });

  test("search path keeps quoted parts", () => {
    expect(searchPathList('"$user", My Schema')).toBe('"$user", "My Schema"');
  });
});

describe("labels and validation", () => {
  test("label: own label, else connection and schema", () => {
    expect(memberLabel(member("a", [], "eu"), conn("a"))).toBe("eu");
    expect(memberLabel(member("a", [{ kind: "schema", schema: "s1" }]), conn("a"))).toBe("a · s1");
    expect(memberLabel(member("a"), undefined)).toBe("Unnamed");
  });

  test("problems", () => {
    const group = (members: GroupMember[], name = "g"): ConnectionGroup => ({ id: "g", name, description: "", members });
    const connections = [conn("a"), conn("k", "kafka")];
    expect(groupProblem(group([member("a")], " "), connections)).toBe("Give the group a name.");
    expect(groupProblem(group([]), connections)).toBe("Add at least one connection.");
    expect(groupProblem(group([member("x")]), connections)).toContain("choose a connection");
    expect(groupProblem(group([member("k")]), connections)).toContain("Kafka");
    expect(groupProblem(group([member("a", [{ kind: "replace", find: "", replace: "x" }])]), connections)).toContain("replace is empty");
    expect(groupProblem(group([member("a"), member("a", [{ kind: "schema", schema: "s" }])]), connections)).toBeNull();
  });
});

describe("result order", () => {
  const m = (name: string, sets: ResultSet[], error: string | null = null) => ({ name, sets, error });

  test("rows first, then failures, then no rows; group order within each", () => {
    const ordered = orderMembers([m("empty", [rowsSet(0)]), m("fail", [failedSet]), m("rows1", [rowsSet(2)]), m("down", [], "could not connect"), m("write", [doneSet]), m("rows2", [rowsSet(1)])]);
    expect(ordered.map((x) => x.name)).toEqual(["rows1", "rows2", "fail", "down", "empty", "write"]);
  });

  test("the shown statement decides: last one, or the first that failed", () => {
    expect(defaultSetIndex([rowsSet(1), rowsSet(0)])).toBe(1);
    expect(defaultSetIndex([rowsSet(1), failedSet, rowsSet(3)])).toBe(1);
    const ordered = orderMembers([m("lastEmpty", [rowsSet(5), rowsSet(0)]), m("lastRows", [rowsSet(0), rowsSet(1)])]);
    expect(ordered.map((x) => x.name)).toEqual(["lastRows", "lastEmpty"]);
  });
});
