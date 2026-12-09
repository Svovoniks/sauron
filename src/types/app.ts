export type DbType = "postgres" | "clickhouse" | "kafka";

export const DB_TYPE_LABEL: Record<DbType, string> = { postgres: "Postgres", clickhouse: "ClickHouse", kafka: "Kafka" };

/** Kafka only: how a connection with a user name logs in. Without a user name there is no login. */
export type SaslMechanism = "plain" | "scram-sha-256" | "scram-sha-512";
export const SASL_MECHANISMS: { value: SaslMechanism; label: string }[] = [
  { value: "scram-sha-512", label: "SCRAM-SHA-512" },
  { value: "scram-sha-256", label: "SCRAM-SHA-256" },
  { value: "plain", label: "PLAIN (password sent as is)" },
];

/**
 * disable: no TLS (ClickHouse: http)
 * prefer:  Postgres only - try TLS, fall back to plaintext
 * require: TLS without certificate verification (ClickHouse: https, no verification)
 * verify-ca: Postgres only - the certificate must chain to a trusted root, the host name is not checked
 * verify:  TLS with full certificate + hostname verification
 */
export type SslMode = "disable" | "prefer" | "require" | "verify-ca" | "verify";

/**
 * Postgres only, libpq's target_session_attrs plus prefer-primary: which node of a multi-host list to keep.
 * prefer-primary: the first host that accepts writes, else the first replica that answers (not a libpq mode)
 * any: the first host that accepts the connection (primary or replica)
 * read-write: the first host that accepts writes (the primary)
 * read-only: the first host that only allows reads (a replica)
 */
export type TargetSessionAttrs = "prefer-primary" | "any" | "read-write" | "read-only";
export const TARGET_SESSION_ATTRS: readonly TargetSessionAttrs[] = ["prefer-primary", "any", "read-write", "read-only"];
export const DEFAULT_TARGET_SESSION_ATTRS: TargetSessionAttrs = "prefer-primary";

/** What a connection is used for; "prod" turns on the production guard and the red markers. */
export type Env = "" | "local" | "staging" | "prod";
export const ENVS: readonly Env[] = ["", "local", "staging", "prod"];
export const ENV_LABEL: Record<Env, string> = { "": "none", local: "local", staging: "staging", prod: "prod" };

/** Persisted connection. The password is NOT part of it - it lives in the OS keychain, keyed by `id`. */
export interface Connection {
  id: string;
  name: string;
  /** Postgres: one host or a comma separated list of cluster nodes, tried in order. */
  host: string;
  /** One port for every host, or (Postgres) a comma separated list with one port per host. */
  port: string;
  username: string;
  database: string;
  db_type: DbType;
  ssl_mode: SslMode;
  read_only: boolean;
  /** Per-statement timeout in seconds, 0 = no timeout. */
  timeout_secs: number;
  env: Env;
  /** Optional free-text note about the connection, shown to AI agents over MCP. */
  description: string;
  /** Postgres certificate file paths (libpq's sslrootcert / sslcert / sslkey), "" when unused. Read on every connect. */
  ssl_root_cert: string;
  ssl_cert: string;
  ssl_key: string;
  /** Use the default certificate files from Settings instead of the three above. */
  use_default_certs: boolean;
  /** Postgres only; "any" for connections saved before multi-host support. */
  target_session_attrs: TargetSessionAttrs;
  /** Kafka only; used when username is set. */
  sasl_mechanism: SaslMechanism;
}

/** Connection being edited in the modal: `password === ""` on an existing connection means "unchanged". */
export type ConnectionDraft = Connection & { password: string };

/**
 * `type` is the UI type chosen by the backend:
 * "bool" | "number" | "json" | "array" | "timestamp" | "timestamp tz" | "string"
 */
export interface ColumnMeta {
  name: string;
  type: string;
}

/** A cell is the exact text the database returned, or null for SQL NULL. */
export type Cell = string | null;

/** Why one statement failed; `position` is the 1-based character offset inside that statement. */
export interface StatementError {
  message: string;
  code: string | null;
  position: number | null;
}

/** What one statement of a script produced (see `execute_script` in lib.rs). */
export interface StatementOutcome {
  sql: string;
  elapsed_ms: number;
  result: QueryResult | null;
  error: StatementError | null;
}

export interface TestStep {
  name: string;
  ok: boolean;
  detail: string;
  ms: number;
}

export interface TestReport {
  ok: boolean;
  steps: TestStep[];
  server_version: string | null;
}

export interface QueryResult {
  columns: ColumnMeta[];
  rows: Cell[][];
  /** True when the row limit cut the result short. */
  truncated: boolean;
  /** Set for statements that return no rows, e.g. "3 rows affected". */
  message: string | null;
}

/** What a backslash command (`\dt`, `\d table`, ...) prints: text laid out exactly like psql. */
export interface MetaResult {
  text: string;
}

export interface SavedQuery {
  id: string;
  name: string;
  query: string;
}

export interface SavedResult {
  id: string;
  name: string;
  query: string;
  columns: ColumnMeta[];
  rows: Cell[][];
  truncated: boolean;
}

/**
 * Changes a group member makes to a query before it runs on that member's connection.
 * schema: Postgres sets search_path for the run, ClickHouse uses it as the database.
 * replace: plain text find and replace in every statement.
 * prepend: statements run first in the same session; their results are not shown.
 */
export type QueryPreprocessor =
  | { kind: "schema"; schema: string }
  | { kind: "replace"; find: string; replace: string }
  | { kind: "prepend"; sql: string };

export type PreprocessorKind = QueryPreprocessor["kind"];

export interface GroupMember {
  id: string;
  /** A standalone connection; the member uses its address, login and safety settings. */
  connectionId: string;
  /** Optional name for the result tab, e.g. when the same connection is in a group twice. */
  label: string;
  preprocessors: QueryPreprocessor[];
}

/** Runs one query on several saved connections at once. */
export interface ConnectionGroup {
  id: string;
  name: string;
  /** Optional free-text note about the group, shown to AI agents over MCP. */
  description: string;
  members: GroupMember[];
}

/** Key used in `queries` / `results` for items shared between all connections. */
export const GLOBAL_SCOPE = "global";

export interface AppData {
  connections: Connection[];
  groups: ConnectionGroup[];
  /** Id of a connection or of a group. */
  activeConnectionId: string | null;
  /** Tab bar order of connection and group ids; ids not listed follow, connections first. */
  tabOrder: string[];
  /** scope (connection id or GLOBAL_SCOPE) -> items */
  queries: Record<string, SavedQuery[]>;
  results: Record<string, SavedResult[]>;
}

export const emptyAppData = (): AppData => ({
  connections: [],
  groups: [],
  activeConnectionId: null,
  tabOrder: [],
  queries: {},
  results: {},
});

export const defaultPort = (dbType: DbType) => (dbType === "postgres" ? "5432" : dbType === "kafka" ? "9092" : "8123");

/** Defaults for a new connection (Settings → Connections). */
export interface DraftDefaults {
  readOnly: boolean;
  timeoutSecs: number;
  sslMode: SslMode;
  /** Default certificates are set in Settings, so new Postgres connections start out using them. */
  useDefaultCerts: boolean;
}

export const emptyDraft = (defaults: Partial<DraftDefaults> = {}): ConnectionDraft => ({
  id: "",
  name: "",
  host: "",
  port: defaultPort("postgres"),
  username: "",
  database: "",
  db_type: "postgres",
  ssl_mode: defaults.sslMode ?? "require",
  read_only: defaults.readOnly ?? true,
  timeout_secs: defaults.timeoutSecs ?? 60,
  env: "",
  description: "",
  ssl_root_cert: "",
  ssl_cert: "",
  ssl_key: "",
  use_default_certs: defaults.useDefaultCerts ?? false,
  target_session_attrs: DEFAULT_TARGET_SESSION_ATTRS,
  sasl_mechanism: "scram-sha-512",
  password: "",
});

export interface Notice {
  id: number;
  kind: "info" | "error";
  text: string;
}
