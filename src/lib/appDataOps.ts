import type { Backup } from "./normalize";
import { GLOBAL_SCOPE, type AppData, type Connection, type ConnectionGroup, type SavedQuery, type SavedResult } from "../types/app";

/** Pure state transitions for AppData. */

type ListKey = "queries" | "results";
type ItemOf<K extends ListKey> = K extends "queries" ? SavedQuery : SavedResult;

export const reorderById = <T extends { id: string }>(items: T[], fromId: string, toId: string): T[] => {
  const fromIndex = items.findIndex((item) => item.id === fromId);
  const toIndex = items.findIndex((item) => item.id === toId);
  if (fromIndex === -1 || toIndex === -1 || fromIndex === toIndex) return items;

  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
};

function withList<K extends ListKey>(
  data: AppData,
  key: K,
  scope: string,
  change: (items: ItemOf<K>[]) => ItemOf<K>[],
): AppData {
  const current = (data[key][scope] ?? []) as ItemOf<K>[];
  const next = change(current);
  if (next === current) return data;
  return { ...data, [key]: { ...data[key], [scope]: next } };
}

export const itemsOf = <K extends ListKey>(data: AppData, key: K, scope: string): ItemOf<K>[] =>
  (data[key][scope] ?? []) as ItemOf<K>[];

export const addItem = <K extends ListKey>(data: AppData, key: K, scope: string, item: ItemOf<K>): AppData =>
  withList(data, key, scope, (items) => [...items, item]);

export const removeItem = <K extends ListKey>(data: AppData, key: K, scope: string, id: string): AppData =>
  withList(data, key, scope, (items) => {
    const next = items.filter((item) => item.id !== id);
    return next.length === items.length ? items : next;
  });

export const updateItem = <K extends ListKey>(
  data: AppData,
  key: K,
  scope: string,
  id: string,
  patch: Partial<ItemOf<K>>,
): AppData =>
  withList(data, key, scope, (items) => items.map((item) => (item.id === id ? { ...item, ...patch } : item)));

export const reorderItems = <K extends ListKey>(
  data: AppData,
  key: K,
  scope: string,
  fromId: string,
  toId: string,
): AppData => withList(data, key, scope, (items) => reorderById(items, fromId, toId));

// --- connections -------------------------------------------------------------------------------

export function upsertConnection(data: AppData, connection: Connection): AppData {
  const exists = data.connections.some((c) => c.id === connection.id);
  const connections = exists
    ? data.connections.map((c) => (c.id === connection.id ? connection : c))
    : [...data.connections, connection];
  return {
    ...data,
    connections,
    activeConnectionId: data.activeConnectionId ?? connection.id,
  };
}

/** Removes a connection or a group with its saved items. A removed connection also leaves every group it was in. */
export function removeConnection(data: AppData, id: string): AppData {
  const connections = data.connections.filter((c) => c.id !== id);
  const groups = data.groups
    .filter((g) => g.id !== id)
    .map((g) => (g.members.some((m) => m.connectionId === id) ? { ...g, members: g.members.filter((m) => m.connectionId !== id) } : g));
  const { [id]: _removedQueries, ...queries } = data.queries;
  const { [id]: _removedResults, ...results } = data.results;
  const stillActive = [...connections, ...groups].some((c) => c.id === data.activeConnectionId);
  return {
    connections,
    groups,
    activeConnectionId: stillActive ? data.activeConnectionId : (connections[0]?.id ?? null),
    tabOrder: data.tabOrder.filter((tabId) => tabId !== id),
    queries,
    results,
  };
}

export function upsertGroup(data: AppData, group: ConnectionGroup): AppData {
  const exists = data.groups.some((g) => g.id === group.id);
  const groups = exists ? data.groups.map((g) => (g.id === group.id ? group : g)) : [...data.groups, group];
  return { ...data, groups };
}

/** Groups that contain this connection. */
export const groupsWith = (data: AppData, connectionId: string): ConnectionGroup[] =>
  data.groups.filter((g) => g.members.some((m) => m.connectionId === connectionId));

export function setActiveConnection(data: AppData, id: string): AppData {
  if (data.activeConnectionId === id || ![...data.connections, ...data.groups].some((c) => c.id === id)) return data;
  return { ...data, activeConnectionId: id };
}

/** Connections and groups in tab bar order. */
export function orderTabs<C extends { id: string }, G extends { id: string }>(connections: C[], groups: G[], order: string[]): (C | G)[] {
  const rank = new Map(order.map((id, index) => [id, index]));
  const all: (C | G)[] = [...connections, ...groups];
  return all
    .map((item, index) => ({ item, key: rank.get(item.id) ?? order.length + index }))
    .sort((a, b) => a.key - b.key)
    .map(({ item }) => item);
}

/** Moves a connection or group tab to the place of another; connections and groups mix freely. */
export function moveTab(data: AppData, fromId: string, toId: string): AppData {
  const tabs = orderTabs(data.connections, data.groups, data.tabOrder);
  const moved = reorderById(tabs, fromId, toId);
  if (moved === tabs) return data;
  const at = new Map(moved.map((tab, index) => [tab.id, index]));
  const byTab = <T extends { id: string }>(items: T[]) => [...items].sort((a, b) => at.get(a.id)! - at.get(b.id)!);
  // The lists follow the tab order too, so the switcher and the MCP server list them the same way.
  return { ...data, connections: byTab(data.connections), groups: byTab(data.groups), tabOrder: moved.map((tab) => tab.id) };
}

// --- backup ------------------------------------------------------------------------------------

/**
 * Export file. Passwords stay in the OS keychain unless `passwords` (connection id -> password) is given,
 * in which case they are written in PLAIN TEXT into the file as a `password` field (the importer reads them back).
 */
export function toBackupFile(data: AppData, passwords: Record<string, string> = {}) {
  const { [GLOBAL_SCOPE]: globalQueries = [], ...queries } = data.queries;
  const { [GLOBAL_SCOPE]: globalResults = [], ...results } = data.results;
  const connections = data.connections.map((connection) =>
    passwords[connection.id] ? { ...connection, password: passwords[connection.id] } : connection,
  );
  return { connections, groups: data.groups, queries, results, globalQueries, globalResults };
}

/** Imported items are added to the existing data; items with the same id replace the existing ones. */
export function mergeBackup(data: AppData, backup: Backup): AppData {
  const connections = [...data.connections];
  for (const incoming of backup.connections) {
    const index = connections.findIndex((c) => c.id === incoming.id);
    if (index === -1) connections.push(incoming);
    else connections[index] = incoming;
  }

  const connectionIds = new Set(connections.map((c) => c.id));
  const groups = [...data.groups];
  for (const incoming of backup.groups) {
    const group = { ...incoming, members: incoming.members.filter((m) => connectionIds.has(m.connectionId)) };
    const index = groups.findIndex((g) => g.id === group.id);
    if (index === -1) groups.push(group);
    else groups[index] = group;
  }

  const mergeScopes = <T extends { id: string }>(
    existing: Record<string, T[]>,
    incoming: Record<string, T[]>,
  ): Record<string, T[]> => {
    const merged: Record<string, T[]> = { ...existing };
    for (const [scope, items] of Object.entries(incoming)) {
      const list = [...(merged[scope] ?? [])];
      for (const item of items) {
        const index = list.findIndex((i) => i.id === item.id);
        if (index === -1) list.push(item);
        else list[index] = item;
      }
      merged[scope] = list;
    }
    return merged;
  };

  return {
    connections,
    groups,
    activeConnectionId: data.activeConnectionId ?? connections[0]?.id ?? null,
    tabOrder: data.tabOrder,
    queries: mergeScopes(data.queries, backup.queries),
    results: mergeScopes(data.results, backup.results),
  };
}
