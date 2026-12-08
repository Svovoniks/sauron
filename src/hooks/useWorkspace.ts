import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cancelQuery, CANCELLED_MESSAGE, executeMetaCommand, executeScript, isMetaCommand } from "../lib/db/query";
import { statementLabel } from "../lib/sql/analyze";
import { splitSqlRanges } from "../lib/sql/splitStatements";
import { isKafkaText, parseKafkaForm } from "../lib/kafka";
import { isDirty, newTab, normalizeSession, serializeSession, sortPinned } from "../lib/workspace";
import { defaultSetIndex, orderMembers, type PreparedMember } from "../lib/groups";
import { readJsonFile, writeFileText } from "../lib/fileStore";
import type { Connection, QueryResult, StatementOutcome } from "../types/app";
import { MESSAGES, type MemberRun, type QueryTab, type ResultSet, type TabRun } from "../types/workspace";

/** If the backend does not confirm a cancel within this time, the UI lets go anyway. */
const ABORT_GRACE_MS = 3_000;
const SAVE_DELAY_MS = 500;
export const ABORTED_MESSAGE = "Query was aborted.";

export interface RunRequest {
  tabId: string;
  /** For group runs, the first member's connection. */
  connection: Connection;
  /** Runs the text on every member instead of on connection. */
  group?: { id: string; name: string; members: PreparedMember[] };
  /** Text to run and its offset inside the tab's editor text. */
  text: string;
  offset: number;
  rowLimit: number;
  psql: { path?: string; useFallback?: boolean };
  /** Run once with this timeout instead of the connection's. */
  timeoutSecs?: number;
}

export interface RunSummary {
  request: RunRequest;
  status: "ok" | "error" | "cancelled";
  ms: number;
  rows: number | null;
  affected: boolean;
  truncated: boolean;
  error: string | null;
  /** The run could not reach the database at all. */
  connectionFailed: boolean;
  sets: ResultSet[];
  /** Group runs: how each member went. */
  members?: { connectionId: string; error: string | null; connectionFailed: boolean }[];
}

const CONNECTION_FAILURE = /HTTP 40[13]|username and password|error connecting|connection refused|connection reset|broken pipe|could not connect|timed out|no such host|failed to lookup|dns error|network is unreachable|connection closed|unexpected eof|error sending request|tcp connect/i;
export const looksLikeConnectionFailure = (message: string) => CONNECTION_FAILURE.test(message);

const labelOf = (outcome: StatementOutcome) => (isKafkaText(outcome.sql) ? (parseKafkaForm(outcome.sql)?.mode ?? "kafka") : statementLabel(outcome.sql));

function summarize(request: RunRequest, sets: ResultSet[], ms: number, error: string | null, cancelled: boolean): RunSummary {
  const failedSet = sets.find((set) => set.error);
  const last = sets[sets.length - 1]?.result ?? null;
  const message = error ?? failedSet?.error?.message ?? null;
  const isCancelled = cancelled || message === CANCELLED_MESSAGE || message === ABORTED_MESSAGE;
  return {
    request,
    status: isCancelled ? "cancelled" : message ? "error" : "ok",
    ms,
    rows: last ? (last.columns.length > 0 ? last.rows.length : affectedRows(last)) : null,
    affected: last ? last.columns.length === 0 && affectedRows(last) !== null : false,
    truncated: Boolean(last?.truncated),
    error: message,
    // ClickHouse reports transport / login problems as the failed statement's error, with no error code.
    connectionFailed: !isCancelled && message !== null && (error !== null || (failedSet?.error?.code ?? null) === null) && looksLikeConnectionFailure(message),
    sets,
  };
}

function summarizeGroup(request: RunRequest, members: MemberRun[], ms: number, cancelled: boolean): RunSummary {
  const each = members.map((m) => ({ member: m, summary: summarize(request, m.sets, m.elapsedMs, m.error, false) }));
  const failed = each.find(({ summary }) => summary.status !== "ok");
  const isCancelled = cancelled || (each.length > 0 && each.every(({ summary }) => summary.status === "cancelled"));
  const rows = each.reduce<number | null>((total, { summary }) => (summary.rows === null ? total : (total ?? 0) + summary.rows), null);
  return {
    request,
    status: isCancelled ? "cancelled" : failed ? "error" : "ok",
    ms,
    rows,
    affected: each.length > 0 && each.every(({ summary }) => summary.affected),
    truncated: each.some(({ summary }) => summary.truncated),
    error: failed ? `${failed.member.label}: ${failed.summary.error}` : null,
    connectionFailed: false,
    sets: [],
    members: each.map(({ member, summary }) => ({ connectionId: member.connectionId, error: summary.error, connectionFailed: summary.connectionFailed })),
  };
}

/** Result sets of one group member: the statements added by preprocessors are left out unless they failed. */
function memberSets(prepared: PreparedMember, outcomes: StatementOutcome[], runOffset: number): ResultSet[] {
  const sets: ResultSet[] = [];
  outcomes.forEach((o, i) => {
    const source = i >= prepared.hidden ? prepared.sources[i - prepared.hidden] : undefined;
    if (!source && !o.error) return;
    sets.push({
      sql: o.sql,
      label: source ? labelOf(o) : "preprocessor",
      elapsedMs: o.elapsed_ms,
      result: o.result,
      error: o.error,
      offset: source && runOffset >= 0 ? runOffset + source.start : -1,
      ...(source && source.text !== o.sql ? { source: source.text } : {}),
    });
  });
  return sets;
}

const affectedRows = (result: QueryResult): number | null => {
  const m = /^(\d[\d,]*) rows? (?:affected|written)/.exec(result.message ?? "");
  return m ? Number(m[1].replace(/,/g, "")) : null;
};

interface Options {
  /** Wait for the app data / settings before creating the first tab. */
  ready: boolean;
  /** Saved connections and groups (tabs pointing elsewhere are reset on restore). Keep it memoized. */
  targets: { id: string }[];
  restoreSession: boolean;
  /** Saved query text lookup for the "unsaved changes" dot. */
  savedText: (tab: QueryTab) => string | null;
  onRunFinished: (summary: RunSummary) => void;
  onError: (message: string) => void;
}

/** Query tabs (persisted) and the latest run of each (memory only). Every tab runs on its own, at the same time as the others. */
export function useWorkspace(options: Options) {
  const [tabs, setTabs] = useState<QueryTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [runs, setRuns] = useState<Record<string, TabRun>>({});
  const [initialized, setInitialized] = useState(false);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeRef = useRef(activeTabId);
  activeRef.current = activeTabId;

  // --- first tabs ------------------------------------------------------------------------------
  useEffect(() => {
    if (!options.ready || initialized) return;
    let cancelled = false;
    (async () => {
      let restored = { activeTabId: null as string | null, tabs: [] as QueryTab[] };
      if (options.restoreSession) {
        try {
          restored = normalizeSession(await readJsonFile("session"), options.targets);
        } catch (error) {
          optionsRef.current.onError(`Could not restore the last session: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (cancelled) return;
      if (restored.tabs.length === 0) {
        const first = newTab({ sql: "SELECT 1" });
        restored = { activeTabId: first.id, tabs: [first] };
      }
      setTabs(restored.tabs);
      setActiveTabId(restored.activeTabId);
      setInitialized(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [options.ready, options.restoreSession, options.targets, initialized]);

  // --- persistence -------------------------------------------------------------------------------
  const saveTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!initialized) return;
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      const content = optionsRef.current.restoreSession ? serializeSession({ activeTabId, tabs }) : serializeSession({ activeTabId: null, tabs: [] });
      writeFileText("session", content).catch((error) => optionsRef.current.onError(`Could not save your tabs: ${error instanceof Error ? error.message : String(error)}`));
    }, SAVE_DELAY_MS);
  }, [tabs, activeTabId, initialized, options.restoreSession]);

  useEffect(() => {
    const flush = () => {
      if (!initialized) return;
      window.clearTimeout(saveTimer.current);
      const o = optionsRef.current;
      void writeFileText("session", o.restoreSession ? serializeSession({ activeTabId: activeRef.current, tabs: tabsRef.current }) : serializeSession({ activeTabId: null, tabs: [] }));
    };
    const onVisibility = () => document.visibilityState === "hidden" && flush();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flush);
    };
  }, [initialized]);

  // --- tab operations ----------------------------------------------------------------------------
  const activeTab = useMemo(() => tabs.find((tab) => tab.id === activeTabId) ?? null, [tabs, activeTabId]);

  const patchTab = useCallback((id: string, patch: Partial<QueryTab>) => {
    setTabs((current) => current.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab)));
  }, []);

  const addTab = useCallback((init: Partial<QueryTab> = {}) => {
    const tab = newTab(init, tabsRef.current);
    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);
    return tab;
  }, []);

  /** Removes a tab; returns the ids of tabs that no longer exist. */
  const closeTabs = useCallback((ids: string[]) => {
    const current = tabsRef.current;
    const closing = new Set(ids);
    let remaining = current.filter((tab) => !closing.has(tab.id));
    let next = activeRef.current;
    if (next && closing.has(next)) {
      const at = current.findIndex((tab) => tab.id === next);
      next = (remaining.find((tab) => current.indexOf(tab) > at) ?? remaining[remaining.length - 1])?.id ?? null;
    }
    if (remaining.length === 0) {
      const fresh = newTab({}, []);
      remaining = [fresh];
      next = fresh.id;
    }
    setTabs(remaining);
    setActiveTabId(next);
    setRuns((r) => {
      const copy = { ...r };
      ids.forEach((id) => delete copy[id]);
      return copy;
    });
    return ids;
  }, []);

  const moveTab = useCallback((fromId: string, toId: string) => {
    setTabs((current) => {
      const from = current.findIndex((t) => t.id === fromId);
      const to = current.findIndex((t) => t.id === toId);
      if (from < 0 || to < 0 || from === to) return current;
      const next = [...current];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  }, []);

  const togglePin = useCallback((id: string) => {
    setTabs((current) => sortPinned(current.map((tab) => (tab.id === id ? { ...tab, pinned: !tab.pinned } : tab))));
  }, []);

  const duplicateTab = useCallback((id: string) => {
    const source = tabsRef.current.find((t) => t.id === id);
    if (!source) return;
    const copy = newTab({ name: `${source.name} copy`, connectionId: source.connectionId, sql: source.sql, kafka: source.kafka }, tabsRef.current);
    setTabs((current) => {
      const index = current.findIndex((t) => t.id === id);
      return [...current.slice(0, index + 1), copy, ...current.slice(index + 1)];
    });
    setActiveTabId(copy.id);
  }, []);

  // --- runs ------------------------------------------------------------------------------------
  /** Running queries by tab. A tab runs one query at a time. */
  const activeRuns = useRef(new Map<string, { id: number; runIds: string[]; request: RunRequest; startedAt: number }>());
  const nextRun = useRef(1);
  const [runningTabIds, setRunningTabIds] = useState<ReadonlySet<string>>(() => new Set());
  const syncRunning = useCallback(() => setRunningTabIds(new Set(activeRuns.current.keys())), []);

  const setRun = useCallback((tabId: string, run: TabRun) => setRuns((current) => ({ ...current, [tabId]: run })), []);
  const patchRun = useCallback(
    (tabId: string, patch: Partial<TabRun>) => setRuns((current) => (current[tabId] ? { ...current, [tabId]: { ...current[tabId], ...patch } } : current)),
    [],
  );

  const finish = useCallback(
    (tabId: string, id: number, apply: () => void) => {
      if (activeRuns.current.get(tabId)?.id !== id) return false;
      activeRuns.current.delete(tabId);
      // A transition: showing a big result takes a while to render, and this lets React do it in slices between frames
      // instead of in one block that freezes the loading animation.
      startTransition(() => {
        syncRunning();
        apply();
      });
      return true;
    },
    [syncRunning],
  );

  const startRun = useCallback(
    (request: RunRequest): boolean => {
      const { tabId, connection } = request;
      if (activeRuns.current.has(tabId)) return false;
      const id = nextRun.current++;
      const runId = `${tabId}#${id}`;
      const startedAt = Date.now();
      const runIds = request.group ? request.group.members.map((_, i) => `${runId}:${i}`) : [runId];
      activeRuns.current.set(tabId, { id, runIds, request, startedAt });
      syncRunning();
      const base: TabRun = {
        status: "running",
        startedAt,
        finishedAt: null,
        connectionId: connection.id,
        connectionName: connection.name,
        runSql: request.text,
        runOffset: request.offset,
        rowLimit: request.rowLimit,
        sets: [],
        activeSet: 0,
        meta: null,
        error: null,
        resultSource: null,
        timeoutSecs: request.timeoutSecs ?? null,
      };

      if (request.group) {
        const { members } = request.group;
        const results: MemberRun[] = members.map((m) => ({
          memberId: m.memberId,
          label: m.label,
          connectionId: m.connection.id,
          connectionName: m.connection.name,
          timeoutSecs: request.timeoutSecs ?? m.connection.timeout_secs,
          status: "running",
          elapsedMs: 0,
          sets: [],
          activeSet: 0,
          error: null,
        }));
        const groupBase = { ...base, connectionId: request.group.id, connectionName: request.group.name };
        setRun(tabId, { ...groupBase, group: { id: request.group.id, name: request.group.name, members: results, activeMember: 0 } });
        let left = members.length;
        const memberDone = (index: number, sets: ResultSet[], error: string | null) => {
          results[index] = { ...results[index], status: "done", elapsedMs: Date.now() - startedAt, sets, activeSet: defaultSetIndex(sets), error };
          left -= 1;
          if (activeRuns.current.get(tabId)?.id !== id) return;
          const group = { id: request.group!.id, name: request.group!.name, members: [...results], activeMember: 0 };
          if (left > 0) {
            patchRun(tabId, { group });
            return;
          }
          const ordered = orderMembers(results);
          const finished = finish(tabId, id, () => {
            if (!tabsRef.current.some((tab) => tab.id === tabId)) return;
            setRun(tabId, { ...groupBase, status: "done", finishedAt: Date.now(), group: { ...group, members: ordered } });
          });
          if (finished) optionsRef.current.onRunFinished(summarizeGroup(request, results, Date.now() - startedAt, false));
        };
        members.forEach((m, index) => {
          if (m.statements.length === m.hidden) return memberDone(index, [], "No SQL statement to execute.");
          const effective = request.timeoutSecs !== undefined ? { ...m.connection, timeout_secs: request.timeoutSecs } : m.connection;
          executeScript(effective, m.statements, request.rowLimit, false, runIds[index])
            .then((outcomes) => memberDone(index, memberSets(m, outcomes, request.offset), null))
            .catch((e: unknown) => memberDone(index, [], e instanceof Error ? e.message : String(e)));
        });
        return true;
      }

      setRun(tabId, base);

      const done = (patch: Partial<TabRun>, sets: ResultSet[], error: string | null, cancelled = false) => {
        const ms = Date.now() - startedAt;
        const finished = finish(tabId, id, () => {
          // The tab may have been closed while the query ran.
          if (!tabsRef.current.some((tab) => tab.id === tabId)) return;
          const firstError = sets.findIndex((set) => set.error);
          setRun(tabId, { ...base, ...patch, status: "done", finishedAt: Date.now(), sets, error, activeSet: firstError >= 0 ? firstError : Math.max(0, sets.length - 1) });
        });
        if (finished) optionsRef.current.onRunFinished(summarize(request, sets, ms, error, cancelled));
      };
      const fail = (e: unknown) => {
        const message = e instanceof Error ? e.message : String(e);
        done({}, [], message, message === CANCELLED_MESSAGE);
      };

      const effective = request.timeoutSecs !== undefined ? { ...connection, timeout_secs: request.timeoutSecs } : connection;

      if (isMetaCommand(request.text)) {
        executeMetaCommand(effective, request.text, request.psql, runId)
          .then((output) => done({ meta: { text: output.text } }, [], null))
          .catch(fail);
        return true;
      }

      // A Kafka form is one "statement": the whole text.
      const ranges = connection.db_type === "kafka" ? [{ text: request.text, start: 0 }] : splitSqlRanges(request.text, connection.db_type);
      if (ranges.length === 0) {
        fail(new Error("No SQL statement to execute."));
        return true;
      }
      executeScript(effective, ranges.map((r) => r.text), request.rowLimit, false, runId)
        .then((outcomes) =>
          done(
            {},
            outcomes.map((o, i): ResultSet => ({ sql: o.sql, label: labelOf(o), elapsedMs: o.elapsed_ms, result: o.result, error: o.error, offset: request.offset + (ranges[i]?.start ?? 0) })),
            null,
          ),
        )
        .catch(fail);
      return true;
    },
    [finish, patchRun, setRun, syncRunning],
  );

  /** Stops the query running in this tab, if any. */
  const abort = useCallback(
    (tabId: string) => {
      const current = activeRuns.current.get(tabId);
      if (!current) return;
      current.runIds.forEach((runId) => void cancelQuery(runId));
      window.setTimeout(() => {
        const finished = finish(tabId, current.id, () => {
          if (!tabsRef.current.some((tab) => tab.id === tabId)) return;
          setRuns((r) => (r[tabId] ? { ...r, [tabId]: { ...r[tabId], status: "done", finishedAt: Date.now(), sets: [], error: ABORTED_MESSAGE, group: null } } : r));
        });
        if (finished) optionsRef.current.onRunFinished(summarize(current.request, [], Date.now() - current.startedAt, ABORTED_MESSAGE, true));
      }, ABORT_GRACE_MS);
    },
    [finish],
  );

  const showSavedResult = useCallback(
    (tabId: string, result: QueryResult, source: string, connectionId: string | null, connectionName: string, sql: string) => {
      setRun(tabId, {
        status: "done",
        startedAt: Date.now(),
        finishedAt: Date.now(),
        connectionId: connectionId ?? "",
        connectionName,
        runSql: sql,
        runOffset: -1,
        rowLimit: result.rows.length,
        sets: [{ sql, label: "saved", elapsedMs: 0, result, error: null, offset: -1 }],
        activeSet: 0,
        meta: null,
        error: null,
        resultSource: source,
        timeoutSecs: null,
      });
    },
    [setRun],
  );

  const reportError = useCallback(
    (tabId: string, message: string) =>
      setRun(tabId, { status: "done", startedAt: Date.now(), finishedAt: Date.now(), connectionId: "", connectionName: "", runSql: "", runOffset: -1, rowLimit: 0, sets: [], activeSet: 0, meta: null, error: message, resultSource: null, timeoutSecs: null }),
    [setRun],
  );

  /** Selects a statement's result; in a group run, of the member on screen. */
  const selectSet = useCallback(
    (tabId: string, index: number) =>
      setRuns((current) => {
        const run = current[tabId];
        if (!run) return current;
        const group = run.group;
        if (!group) return { ...current, [tabId]: { ...run, activeSet: index } };
        const members = group.members.map((m, i) => (i === group.activeMember ? { ...m, activeSet: index } : m));
        return { ...current, [tabId]: { ...run, group: { ...group, members } } };
      }),
    [],
  );

  const selectMember = useCallback(
    (tabId: string, index: number) =>
      setRuns((current) => {
        const group = current[tabId]?.group;
        return group ? { ...current, [tabId]: { ...current[tabId], group: { ...group, activeMember: index } } } : current;
      }),
    [],
  );

  const dirtyTabs = useMemo(() => new Set(tabs.filter((tab) => isDirty(tab, options.savedText(tab))).map((tab) => tab.id)), [tabs, options]);

  return {
    tabs,
    activeTab,
    activeTabId,
    setActiveTabId,
    initialized,
    runs,
    runningTabIds,
    dirtyTabs,
    patchTab,
    addTab,
    closeTabs,
    moveTab,
    togglePin,
    duplicateTab,
    startRun,
    abort,
    showSavedResult,
    reportError,
    selectSet,
    selectMember,
    MESSAGES,
  };
}
