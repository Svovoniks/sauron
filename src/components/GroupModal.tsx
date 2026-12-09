import { useState } from "react";
import { canJoinGroup, emptyPreprocessor, groupProblem, memberLabel, newMember, PREPROCESSOR_LABEL } from "../lib/groups";
import { DB_TYPE_LABEL, type Connection, type ConnectionGroup, type GroupMember, type PreprocessorKind, type QueryPreprocessor } from "../types/app";
import { ChevronDownIcon, CloseIcon, PlusIcon } from "./icons";
import { Modal } from "./Modal";

interface GroupModalProps {
  initial: ConnectionGroup;
  isEditing: boolean;
  connections: Connection[];
  onClose: () => void;
  onSave: (group: ConnectionGroup) => void;
}

const KINDS: PreprocessorKind[] = ["schema", "replace", "prepend"];

const KIND_HINT: Record<PreprocessorKind, string> = {
  schema: "Postgres: search_path for this run (a comma separated list works). ClickHouse: the database to use.",
  replace: "Every occurrence of the text in the query is replaced before it is sent.",
  prepend: "Runs first, in the same session. Its result is not shown unless it fails.",
};

function PreprocessorRow({ value, dbType, onChange, onRemove }: { value: QueryPreprocessor; dbType: Connection["db_type"] | null; onChange: (next: QueryPreprocessor) => void; onRemove: () => void }) {
  return (
    <div className="pre-row">
      <div className="pre-head">
        <span className="pre-kind">{PREPROCESSOR_LABEL[value.kind]}</span>
        <span className="pre-hint">{KIND_HINT[value.kind]}</span>
        <button aria-label={`Remove ${PREPROCESSOR_LABEL[value.kind].toLowerCase()}`} className="host-remove" onClick={onRemove} title="Remove" type="button">
          <CloseIcon />
        </button>
      </div>
      {value.kind === "schema" ? (
        <input aria-label="Schema" autoCorrect="off" onChange={(e) => onChange({ ...value, schema: e.target.value })} placeholder={dbType === "clickhouse" ? "analytics" : "shard_01"} spellCheck={false} type="text" value={value.schema} />
      ) : value.kind === "replace" ? (
        <div className="pre-replace">
          <input aria-label="Find" autoCorrect="off" onChange={(e) => onChange({ ...value, find: e.target.value })} placeholder="find, e.g. orders_v1" spellCheck={false} type="text" value={value.find} />
          <span className="muted">→</span>
          <input aria-label="Replace with" autoCorrect="off" onChange={(e) => onChange({ ...value, replace: e.target.value })} placeholder="replace with" spellCheck={false} type="text" value={value.replace} />
        </div>
      ) : (
        <textarea aria-label="Statements to run first" className="mono" onChange={(e) => onChange({ ...value, sql: e.target.value })} placeholder={dbType === "clickhouse" ? "SET max_threads = 4" : "set statement_timeout = '10s'"} rows={2} spellCheck={false} value={value.sql} />
      )}
    </div>
  );
}

export function GroupModal({ initial, isEditing, connections, onClose, onSave }: GroupModalProps) {
  const [group, setGroup] = useState<ConnectionGroup>(initial);
  const [submitted, setSubmitted] = useState(false);
  const [addMenu, setAddMenu] = useState<string | null>(null);
  const eligible = connections.filter(canJoinGroup);
  const error = groupProblem(group, connections);

  const patchMember = (id: string, change: (member: GroupMember) => GroupMember) =>
    setGroup((g) => ({ ...g, members: g.members.map((m) => (m.id === id ? change(m) : m)) }));
  const moveMember = (index: number, delta: -1 | 1) =>
    setGroup((g) => {
      const to = index + delta;
      if (to < 0 || to >= g.members.length) return g;
      const members = [...g.members];
      [members[index], members[to]] = [members[to], members[index]];
      return { ...g, members };
    });

  return (
    <Modal className="connection-modal group-modal" onClose={onClose} title={isEditing ? "Edit Connection Group" : "New Connection Group"}>
      <form
        className="modal-form"
        onSubmit={(event) => {
          event.preventDefault();
          setSubmitted(true);
          if (!error) onSave({ ...group, name: group.name.trim(), description: group.description.trim() });
        }}
      >
        <p className="field-hint">A query run on the group runs on every connection below at the same time, with one result tab per connection.</p>
        <div className="form-group">
          <label htmlFor="group-name">Group Name</label>
          <input autoCorrect="off" id="group-name" onChange={(e) => setGroup((g) => ({ ...g, name: e.target.value }))} placeholder="e.g. orders, all shards" type="text" value={group.name} />
        </div>
        <div className="form-group">
          <label htmlFor="group-description">
            Description <span className="optional">(optional)</span>
          </label>
          <textarea
            id="group-description"
            onChange={(e) => setGroup((g) => ({ ...g, description: e.target.value }))}
            placeholder="e.g. Every orders shard on prod. Use for counts across shards."
            rows={3}
            value={group.description}
          />
          <p className="field-hint">Shown when you hover over the group tab, and to AI agents that list your connections over MCP.</p>
        </div>

        <div className="form-group">
          <label>Connections</label>
          {group.members.length === 0 ? <p className="field-hint">No connections yet.</p> : null}
          {group.members.map((member, index) => {
            const connection = connections.find((c) => c.id === member.connectionId);
            return (
              <div className="member-card" key={member.id}>
                <div className="member-head">
                  <span className="member-n">{index + 1}</span>
                  <select aria-label={`Connection ${index + 1}`} onChange={(e) => patchMember(member.id, (m) => ({ ...m, connectionId: e.target.value }))} value={member.connectionId}>
                    {connection ? null : <option value="">Choose a connection…</option>}
                    {eligible.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name || "Unnamed"} · {DB_TYPE_LABEL[c.db_type]}
                        {c.env ? ` · ${c.env}` : ""}
                      </option>
                    ))}
                  </select>
                  <button aria-label="Move up" className="host-remove" disabled={index === 0} onClick={() => moveMember(index, -1)} title="Move up" type="button">
                    <ChevronDownIcon className="flip" size={13} />
                  </button>
                  <button aria-label="Move down" className="host-remove" disabled={index === group.members.length - 1} onClick={() => moveMember(index, 1)} title="Move down" type="button">
                    <ChevronDownIcon size={13} />
                  </button>
                  <button aria-label={`Remove connection ${index + 1}`} className="host-remove" onClick={() => setGroup((g) => ({ ...g, members: g.members.filter((m) => m.id !== member.id) }))} title="Remove from the group" type="button">
                    <CloseIcon />
                  </button>
                </div>
                <input
                  aria-label={`Result tab name of connection ${index + 1}`}
                  autoCorrect="off"
                  className="member-label"
                  onChange={(e) => patchMember(member.id, (m) => ({ ...m, label: e.target.value }))}
                  placeholder={`Result tab name (optional): ${memberLabel({ ...member, label: "" }, connection)}`}
                  type="text"
                  value={member.label}
                />
                {member.preprocessors.map((p, i) => (
                  <PreprocessorRow
                    dbType={connection?.db_type ?? null}
                    key={i}
                    onChange={(next) => patchMember(member.id, (m) => ({ ...m, preprocessors: m.preprocessors.map((x, j) => (j === i ? next : x)) }))}
                    onRemove={() => patchMember(member.id, (m) => ({ ...m, preprocessors: m.preprocessors.filter((_, j) => j !== i) }))}
                    value={p}
                  />
                ))}
                <div className="pre-add">
                  {addMenu === member.id ? (
                    KINDS.map((kind) => (
                      <button
                        className="host-add"
                        key={kind}
                        onClick={() => {
                          patchMember(member.id, (m) => ({ ...m, preprocessors: [...m.preprocessors, emptyPreprocessor(kind)] }));
                          setAddMenu(null);
                        }}
                        title={KIND_HINT[kind]}
                        type="button"
                      >
                        {PREPROCESSOR_LABEL[kind]}
                      </button>
                    ))
                  ) : (
                    <button className="host-add" onClick={() => setAddMenu(member.id)} type="button">
                      <PlusIcon size={13} />
                      Add preprocessor
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          <button
            className="host-add"
            disabled={eligible.length === 0}
            onClick={() => {
              const used = new Set(group.members.map((m) => m.connectionId));
              const next = eligible.find((c) => !used.has(c.id)) ?? eligible[0];
              if (next) setGroup((g) => ({ ...g, members: [...g.members, newMember(next.id)] }));
            }}
            type="button"
          >
            <PlusIcon size={13} />
            Add connection
          </button>
          {eligible.length === 0 ? <p className="field-hint">Save a Postgres or ClickHouse connection first.</p> : null}
          <p className="field-hint">Preprocessors apply in order. The same connection can be added twice, e.g. with two different schemas.</p>
        </div>

        {submitted && error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="modal-buttons">
          <button className="button cancel-button" onClick={onClose} type="button">
            Cancel
          </button>
          <button className="button save-button" type="submit">
            {isEditing ? "Save" : "Create group"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
