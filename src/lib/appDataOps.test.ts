import { describe, expect, test } from "bun:test";
import {
  addItem,
  mergeBackup,
  removeConnection,
  removeItem,
  moveTab,
  orderTabs,
  reorderItems,
  setActiveConnection,
  toBackupFile,
  updateItem,
  upsertConnection,
  upsertGroup,
} from "./appDataOps";
import { normalizeBackup } from "./normalize";
import { GLOBAL_SCOPE, emptyAppData, type AppData, type Connection } from "../types/app";

const conn = (id: string): Connection => ({
  id,
  name: id,
  host: "h",
  port: "1",
  username: "u",
  database: "d",
  db_type: "postgres",
  ssl_mode: "require",
  read_only: true,
  timeout_secs: 0,
  env: "",
  description: "",
  ssl_root_cert: "",
  ssl_cert: "",
  ssl_key: "",
  use_default_certs: false,
  target_session_attrs: "any",
  sasl_mechanism: "scram-sha-512",
});
const query = (id: string) => ({ id, name: id, query: `select '${id}'` });

describe("connections", () => {
  test("first connection becomes active, upsert replaces by id", () => {
    let d = upsertConnection(emptyAppData(), conn("a"));
    expect(d.activeConnectionId).toBe("a");
    d = upsertConnection(d, conn("b"));
    expect(d.activeConnectionId).toBe("a");
    d = upsertConnection(d, { ...conn("b"), name: "renamed" });
    expect(d.connections.map((c) => c.name)).toEqual(["a", "renamed"]);
  });

  test("removing the active connection activates the first remaining one and drops its saved items", () => {
    let d: AppData = emptyAppData();
    d = upsertConnection(upsertConnection(d, conn("a")), conn("b"));
    d = addItem(d, "queries", "a", query("q1"));
    d = addItem(d, "queries", GLOBAL_SCOPE, query("g1"));
    const next = removeConnection(d, "a");
    expect(next.activeConnectionId).toBe("b");
    expect(Object.keys(next.queries)).toEqual([GLOBAL_SCOPE]);
    expect(d.connections).toHaveLength(2); // input untouched
    expect(removeConnection(next, "b").activeConnectionId).toBeNull();
  });

  test("setActiveConnection ignores unknown ids; reorder is a no-op for unknown ids", () => {
    const d = upsertConnection(upsertConnection(emptyAppData(), conn("a")), conn("b"));
    expect(setActiveConnection(d, "zzz")).toBe(d);
    expect(setActiveConnection(d, "b").activeConnectionId).toBe("b");
    expect(moveTab(d, "a", "zzz")).toBe(d);
    expect(moveTab(d, "a", "b").connections.map((c) => c.id)).toEqual(["b", "a"]);
  });
});

describe("saved lists", () => {
  test("add, update, reorder, remove", () => {
    let d = emptyAppData();
    d = addItem(d, "queries", "s", query("1"));
    d = addItem(d, "queries", "s", query("2"));
    d = updateItem(d, "queries", "s", "1", { query: "changed" });
    expect(d.queries.s[0].query).toBe("changed");
    d = reorderItems(d, "queries", "s", "1", "2");
    expect(d.queries.s.map((q) => q.id)).toEqual(["2", "1"]);
    d = removeItem(d, "queries", "s", "2");
    expect(d.queries.s.map((q) => q.id)).toEqual(["1"]);
  });

  test("operations do not mutate their input and return the same object when nothing changes", () => {
    const d = addItem(emptyAppData(), "queries", "s", query("1"));
    expect(removeItem(d, "queries", "s", "nope")).toBe(d);
    expect(reorderItems(d, "queries", "s", "1", "1")).toBe(d);
    const before = JSON.stringify(d);
    updateItem(d, "queries", "s", "1", { name: "x" });
    expect(JSON.stringify(d)).toBe(before);
  });
});

describe("backup", () => {
  test("export has no passwords and round-trips through normalizeBackup", () => {
    let d = upsertConnection(emptyAppData(), conn("a"));
    d = addItem(d, "queries", "a", query("q"));
    d = addItem(d, "queries", GLOBAL_SCOPE, query("g"));
    d = addItem(d, "results", GLOBAL_SCOPE, {
      id: "r",
      name: "r",
      query: "select 1",
      columns: [{ name: "x", type: "number" }],
      rows: [["1"], [null]],
      truncated: false,
    });
    const file = JSON.parse(JSON.stringify(toBackupFile(d)));
    expect(JSON.stringify(file)).not.toContain("password");
    expect(file.globalQueries).toHaveLength(1);

    const backup = normalizeBackup(file)!;
    expect(backup.connections).toEqual(d.connections);
    expect(backup.queries.a).toEqual(d.queries.a);
    expect(backup.queries[GLOBAL_SCOPE]).toEqual(d.queries[GLOBAL_SCOPE]);
    expect(backup.results[GLOBAL_SCOPE]).toEqual(d.results[GLOBAL_SCOPE]);
  });

  test("passwords are only exported when asked for, and the importer hands them back", () => {
    const d = upsertConnection(upsertConnection(emptyAppData(), conn("a")), conn("b"));
    expect(JSON.stringify(toBackupFile(d))).not.toContain("password");

    const file = JSON.parse(JSON.stringify(toBackupFile(d, { a: "s3cret" })));
    expect(file.connections[0].password).toBe("s3cret");
    expect("password" in file.connections[1]).toBe(false);

    const backup = normalizeBackup(file)!;
    expect(backup.legacyPasswords).toEqual({ a: "s3cret" });
    expect(JSON.stringify(backup.connections)).not.toContain("s3cret"); // never kept on the connection itself
  });

  test("merge adds new items, replaces same ids and never deletes existing data", () => {
    let d = upsertConnection(emptyAppData(), conn("a"));
    d = addItem(d, "queries", "a", query("mine"));
    const merged = mergeBackup(d, {
      connections: [{ ...conn("a"), name: "from file" }, conn("b")],
      groups: [],
      legacyPasswords: {},
      queries: { a: [query("theirs")], b: [query("b1")] },
      results: {},
    });
    expect(merged.connections.map((c) => c.name)).toEqual(["from file", "b"]);
    expect(merged.queries.a.map((q) => q.id)).toEqual(["mine", "theirs"]);
    expect(merged.queries.b).toHaveLength(1);
    expect(merged.activeConnectionId).toBe("a");
    expect(d.connections[0].name).toBe("a");
  });
});

describe("groups", () => {
  const group = (id: string, ...connectionIds: string[]) => ({ id, name: id, description: "", members: connectionIds.map((c) => ({ id: `${id}-${c}`, connectionId: c, label: "", preprocessors: [] })) });

  test("deleting a connection removes it from groups; deleting a group keeps its connections", () => {
    let d = upsertConnection(upsertConnection(emptyAppData(), conn("a")), conn("b"));
    d = upsertGroup(d, group("g", "a", "b", "a"));
    d = addItem(d, "queries", "g", query("q"));
    d = setActiveConnection(d, "g");
    expect(d.activeConnectionId).toBe("g");

    const withoutA = removeConnection(d, "a");
    expect(withoutA.groups[0].members.map((m) => m.connectionId)).toEqual(["b"]);
    expect(withoutA.activeConnectionId).toBe("g");

    const withoutG = removeConnection(d, "g");
    expect(withoutG.groups).toEqual([]);
    expect(withoutG.connections.map((c) => c.id)).toEqual(["a", "b"]);
    expect(withoutG.queries.g).toBeUndefined();
    expect(withoutG.activeConnectionId).toBe("a");
  });

  test("a group tab can move between and before connections; new tabs go last", () => {
    let d = upsertConnection(upsertConnection(emptyAppData(), conn("a")), conn("b"));
    d = upsertGroup(upsertGroup(d, group("g1", "a")), group("g2", "b"));
    const ids = (x: AppData) => orderTabs(x.connections, x.groups, x.tabOrder).map((t) => t.id);
    expect(ids(d)).toEqual(["a", "b", "g1", "g2"]);

    d = moveTab(d, "g2", "a");
    expect(ids(d)).toEqual(["g2", "a", "b", "g1"]);
    d = moveTab(d, "g1", "b");
    expect(ids(d)).toEqual(["g2", "a", "g1", "b"]);
    expect(d.groups.map((g) => g.id)).toEqual(["g2", "g1"]);

    d = upsertConnection(d, conn("c"));
    expect(ids(d)).toEqual(["g2", "a", "g1", "b", "c"]);
    d = removeConnection(d, "g2");
    expect(d.tabOrder).toEqual(["a", "g1", "b"]);
    expect(ids(d)).toEqual(["a", "g1", "b", "c"]);
  });

  test("backup round trip keeps groups and their saved items; members of unknown connections are dropped on merge", () => {
    let d = upsertConnection(emptyAppData(), conn("a"));
    d = upsertGroup(d, group("g", "a"));
    d = addItem(d, "queries", "g", query("q"));
    const backup = normalizeBackup(JSON.parse(JSON.stringify(toBackupFile(d))))!;
    expect(backup.groups).toEqual(d.groups);
    expect(backup.queries.g).toEqual(d.queries.g);

    const merged = mergeBackup(emptyAppData(), { ...backup, connections: [], groups: [group("h", "a", "zzz")] });
    expect(merged.groups[0].members).toEqual([]);
  });
});
