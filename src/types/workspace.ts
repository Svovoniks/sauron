import type { QueryResult, StatementError } from "./app";

/** One editor tab. Tabs are persisted (session.json); their results are not. */
export interface QueryTab {
  id: string;
  name: string;
  /** Connection the tab runs on; null until one is chosen. */
  connectionId: string | null;
  sql: string;
  /** The Kafka form (JSON, see lib/kafka.ts) used while the tab is on a Kafka connection; "" until first used. Kept apart from sql so switching connections loses neither. */
  kafka: string;
  /** Saved query this tab was loaded from / saved as (to show unsaved edits and overwrite it). */
  savedQueryId: string | null;
  savedScope: string | null;
  pinned: boolean;
}

/** Result of one statement of a run. */
export interface ResultSet {
  sql: string;
  /** "select", "update", "psql", ... */
  label: string;
  elapsedMs: number;
  result: QueryResult | null;
  error: StatementError | null;
  /** Offset of the statement inside the text that was run (to put error markers in the editor). */
  offset: number;
  /** Group runs: the statement as written in the editor, when preprocessors changed what was sent. */
  source?: string;
}

export type RunStatus = "running" | "done";

/** What one connection of a group run produced. */
export interface MemberRun {
  memberId: string;
  label: string;
  connectionId: string;
  connectionName: string;
  /** Timeout the member ran with, for the error card. */
  timeoutSecs: number;
  status: RunStatus;
  elapsedMs: number;
  sets: ResultSet[];
  activeSet: number;
  /** The member failed as a whole (could not connect, aborted, ...). */
  error: string | null;
}

/** A run on a connection group: one result per member, ordered for display once every member is done. */
export interface GroupRun {
  id: string;
  name: string;
  members: MemberRun[];
  /** Index into members of the result on screen. */
  activeMember: number;
}

/** The latest run of a tab. Kept in memory only. */
export interface TabRun {
  status: RunStatus;
  startedAt: number;
  finishedAt: number | null;
  connectionId: string;
  connectionName: string;
  /** The text sent to the database and where it starts inside the editor text (-1 = unknown). */
  runSql: string;
  runOffset: number;
  rowLimit: number;
  sets: ResultSet[];
  /** Index into `sets`, or MESSAGES for the log. */
  activeSet: number;
  /** Output of a backslash command. */
  meta: { text: string } | null;
  /** The run failed as a whole (could not connect, aborted, ...). */
  error: string | null;
  /** Set when the run replayed a result (no database involved): where it came from, shown above the table. */
  resultSource: string | null;
  /** Timeout override this run used, if any. */
  timeoutSecs: number | null;
  /** Set for runs on a connection group; then connectionId / connectionName are the group's. */
  group?: GroupRun | null;
}

export const MESSAGES = -1;

export const isRunning = (run: TabRun | null | undefined) => run?.status === "running";

/**
 * The run as the result panel shows it: for a finished group run, the selected member's result in place of
 * the run's own, so everything that shows one result works unchanged.
 */
export function viewOfRun(run: TabRun | null): TabRun | null {
  const member = run?.group && run.status === "done" ? run.group.members[run.group.activeMember] : null;
  if (!run || !member) return run;
  return {
    ...run,
    connectionId: member.connectionId,
    connectionName: member.connectionName,
    sets: member.sets,
    activeSet: member.activeSet,
    error: member.error,
    timeoutSecs: member.timeoutSecs,
  };
}
