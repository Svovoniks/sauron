import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { ConnStatus } from "../hooks/useConnectionStatus";
import { useSortableTabs } from "../hooks/useSortableTabs";
import { comboText, isMac } from "../lib/settings";
import { DB_TYPE_LABEL, ENV_LABEL, ENVS, type Connection, type ConnectionGroup, type Env } from "../types/app";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { BoltIcon, ChevronDownIcon, CopyIcon, DatabaseIcon, DotsIcon, DownloadIcon, EditIcon, GearIcon, LayersIcon, LinkIcon, LockIcon, PlusIcon, TrashIcon, UploadIcon } from "./icons";
import { WindowControls } from "./WindowControls";

interface ConnectionTabsProps {
  connections: Connection[];
  groups: ConnectionGroup[];
  /** Connections and groups in tab bar order. */
  tabs: (Connection | ConnectionGroup)[];
  /** Id of the active connection or group. */
  activeConnectionId: string | null;
  statusOf: (id: string) => ConnStatus;
  highlightProd: boolean;
  settingsShortcut: string;
  onAddConnection: () => void;
  onAddFromUrl: () => void;
  onEditConnection: (connection: Connection) => void;
  onDuplicateConnection: (connection: Connection) => void;
  onDeleteConnection: (connection: Connection) => void;
  onTestConnection: (connection: Connection) => void;
  onCopyUrl: (connection: Connection) => void;
  onSetEnv: (connection: Connection, env: Env) => void;
  onToggleReadOnly: (connection: Connection) => void;
  onSelectTab: (connection: Connection) => void;
  onAddGroup: () => void;
  onEditGroup: (group: ConnectionGroup) => void;
  onDuplicateGroup: (group: ConnectionGroup) => void;
  onDeleteGroup: (group: ConnectionGroup) => void;
  onTestGroup: (group: ConnectionGroup) => void;
  onSelectGroup: (group: ConnectionGroup) => void;
  /** Moves a connection or group tab to the place of another. */
  onReorderTabs: (fromId: string, toId: string) => void;
  onImportConnections: () => void;
  onExportConnections: () => void;
  onOpenSettings: () => void;
  onWindowDragStart: (event: MouseEvent<HTMLDivElement>) => void;
}

// Kafka has no database, and its user is optional (plaintext clusters need none).
const isConnectionIncomplete = (c: Connection) =>
  !c.name.trim() || !c.host.trim() || !c.port.trim() || (c.db_type !== "kafka" && (!c.database.trim() || !c.username.trim()));

const isGroup = (tab: Connection | ConnectionGroup): tab is ConnectionGroup => "members" in tab;

const STATUS_TEXT = { ok: "Connected", err: "Last attempt failed", checking: "Checking…", "": "Not connected yet" } as const;

/** Event the ⌘O shortcut sends to open the connection switcher. */
export const OPEN_SWITCHER_EVENT = "sauron:open-switcher";

interface OpenMenu {
  /** The control that opened it: clicking that control again closes the menu instead of reopening it. */
  owner: string;
  x: number;
  y: number;
  items: MenuItem[];
}

export function ConnectionTabs(props: ConnectionTabsProps) {
  const { connections, groups, activeConnectionId, statusOf, highlightProd } = props;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const switcherRef = useRef<HTMLButtonElement | null>(null);
  const sort = useSortableTabs(containerRef, props.onReorderTabs);
  const [menu, setMenu] = useState<OpenMenu | null>(null);

  const connectionMenu = (connection: Connection, x: number, y: number): OpenMenu => {
    const status = statusOf(connection.id);
    const items: MenuItem[] = [
      { type: "label", text: `${connection.name || "Unnamed"} · ${DB_TYPE_LABEL[connection.db_type]}${status.version ? ` · ${status.version.replace(/^PostgreSQL |^ClickHouse |^Kafka · /, "")}` : ""}` },
      { label: "Edit…", icon: <EditIcon />, onSelect: () => props.onEditConnection(connection) },
      { label: "Duplicate", icon: <CopyIcon />, onSelect: () => props.onDuplicateConnection(connection) },
      { label: "Test connection", icon: <BoltIcon />, onSelect: () => props.onTestConnection(connection) },
      { label: "Copy connection URL", icon: <LinkIcon />, hint: "no password", onSelect: () => props.onCopyUrl(connection) },
      { type: "separator" },
      { type: "label", text: "Environment" },
      ...ENVS.map((env): MenuItem => ({ label: ENV_LABEL[env], checked: connection.env === env, onSelect: () => props.onSetEnv(connection, env) })),
      { type: "separator" },
      { label: connection.read_only ? "Allow writes" : "Make read-only", icon: <LockIcon />, onSelect: () => props.onToggleReadOnly(connection) },
      { type: "separator" },
      { label: "Delete…", icon: <TrashIcon />, danger: true, onSelect: () => props.onDeleteConnection(connection) },
    ];
    return { owner: `connection:${connection.id}`, x, y, items };
  };

  const groupMenu = (group: ConnectionGroup, x: number, y: number): OpenMenu => ({
    owner: `group:${group.id}`,
    x,
    y,
    items: [
      { type: "label", text: `${group.name || "Unnamed"} · group of ${group.members.length}` },
      { label: "Edit…", icon: <EditIcon />, onSelect: () => props.onEditGroup(group) },
      { label: "Duplicate", icon: <CopyIcon />, onSelect: () => props.onDuplicateGroup(group) },
      { label: "Test connections", icon: <BoltIcon />, onSelect: () => props.onTestGroup(group) },
      { type: "separator" },
      ...group.members.map((member): MenuItem => {
        const connection = connections.find((c) => c.id === member.connectionId);
        return { label: member.label || connection?.name || "Unnamed", icon: <DatabaseIcon />, hint: connection?.env || undefined, onSelect: () => connection && props.onEditConnection(connection) };
      }),
      { type: "separator" },
      { label: "Delete group…", icon: <TrashIcon />, danger: true, onSelect: () => props.onDeleteGroup(group) },
    ],
  });

  /** Green when every member answered, red when one failed. */
  const groupStatus = (group: ConnectionGroup): string => {
    const states = group.members.map((m) => statusOf(m.connectionId).state);
    if (states.includes("err")) return "err";
    if (states.includes("checking")) return "checking";
    return states.length > 0 && states.every((s) => s === "ok") ? "ok" : "";
  };

  const switcherMenu = (): OpenMenu | null => {
    const rect = switcherRef.current?.getBoundingClientRect();
    if (!rect) return null;
    return {
      owner: "switcher",
      x: rect.left,
      y: rect.bottom + 6,
      items: [
        { type: "label", text: "Switch connection" },
        ...props.tabs.map((tab, index): MenuItem => {
          const hint = index < 9 ? comboText(`Mod+${index + 1}`) : undefined;
          if (isGroup(tab))
            return {
              label: (
                <>
                  {tab.name || "Unnamed"} <span className="muted">· group of {tab.members.length}</span>
                </>
              ),
              icon: <LayersIcon />,
              hint,
              checked: tab.id === activeConnectionId,
              onSelect: () => props.onSelectGroup(tab),
            };
          return {
            label: (
              <>
                {tab.name || "Unnamed"} <span className="muted">· {tab.database || tab.host}</span>
              </>
            ),
            icon: tab.read_only ? <LockIcon /> : <DatabaseIcon />,
            hint,
            checked: tab.id === activeConnectionId,
            onSelect: () => props.onSelectTab(tab),
          };
        }),
        ...(props.tabs.length === 0 ? [{ type: "label", text: "No connections yet" } as MenuItem] : []),
      ],
    };
  };

  /** Opens `next`, or closes the menu when it is already open for the same control. */
  const toggleMenu = (next: OpenMenu | null) => setMenu((current) => (!next || current?.owner === next.owner ? null : next));

  useEffect(() => {
    const open = () => toggleMenu(switcherMenu());
    window.addEventListener(OPEN_SWITCHER_EVENT, open);
    return () => window.removeEventListener(OPEN_SWITCHER_EVENT, open);
  });

  const addMenu = (event: MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    toggleMenu({
      owner: "add",
      x: rect.left,
      y: rect.bottom + 6,
      items: [
        { label: "New connection…", icon: <PlusIcon />, onSelect: props.onAddConnection },
        { label: "Paste connection URL…", icon: <LinkIcon />, onSelect: props.onAddFromUrl },
        { label: "New connection group…", icon: <LayersIcon />, onSelect: props.onAddGroup },
        { type: "separator" },
        { label: "Import from file…", icon: <UploadIcon />, onSelect: props.onImportConnections },
        { label: "Export…", icon: <DownloadIcon />, onSelect: props.onExportConnections },
      ],
    });
  };

  // Selecting a connection from anywhere (switcher, palette, Mod+1..9, sidebar) brings its tab into view.
  useEffect(() => {
    const bar = containerRef.current;
    const tab = bar?.querySelector<HTMLElement>(".conn-tab.active");
    if (!bar || !tab) return;
    const margin = 24;
    const barBox = bar.getBoundingClientRect();
    const tabBox = tab.getBoundingClientRect();
    const left = tabBox.left - barBox.left + bar.scrollLeft;
    const right = left + tabBox.width;
    if (left - margin < bar.scrollLeft) bar.scrollTo({ left: Math.max(0, left - margin), behavior: "smooth" });
    else if (right + margin > bar.scrollLeft + bar.clientWidth) bar.scrollTo({ left: right + margin - bar.clientWidth, behavior: "smooth" });
  }, [activeConnectionId, connections.length, groups.length]);

  const tabLabel = (connection: Connection): ReactNode => connection.name || "Unnamed";

  const groupTab = (group: ConnectionGroup, index: number) => {
    const active = group.id === activeConnectionId;
    const members = group.members.map((m) => connections.find((c) => c.id === m.connectionId)).filter((c): c is Connection => c !== undefined);
    const prod = highlightProd && members.some((c) => c.env === "prod");
    return (
      <div
        className={`conn-tab group-tab ${active ? "active" : ""} ${members.length === 0 ? "invalid" : ""} ${sort.draggingId === group.id ? "dragging" : ""} ${prod ? "env-prod prod-marked" : "env-none"}`}
        data-sort-id={group.id}
        key={group.id}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu(groupMenu(group, event.clientX, event.clientY));
        }}
        onPointerDown={(event) => sort.onPointerDown(event, group.id)}
        style={sort.styleOf(group.id)}
        title={`Group: ${members.map((c) => c.name || "Unnamed").join(", ") || "no connections"}${group.description ? `\n${group.description}` : ""}`}
      >
        <button aria-label={`${group.name || "Unnamed"} (group${index < 9 ? `, ${comboText("Mod+" + (index + 1))}` : ""})`} aria-pressed={active} className="conn-tab-main" onClick={() => props.onSelectGroup(group)} type="button">
          <span className={`conn-dot ${groupStatus(group)}`} />
          <span className="conn-lock">
            <LayersIcon size={12} />
          </span>
          <span className="conn-name">{group.name || "Unnamed"}</span>
          <span className="env-tag">{members.length}</span>
        </button>
        <button
          aria-label={`Actions for ${group.name || "Unnamed"}`}
          className="conn-more"
          data-menu-anchor
          onClick={(event) => {
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            toggleMenu(groupMenu(group, rect.left, rect.bottom + 6));
          }}
          title="Group actions"
          type="button"
        >
          <DotsIcon />
        </button>
      </div>
    );
  };

  return (
    <div className="connection-bar" onMouseDown={(event) => event.target === event.currentTarget && props.onWindowDragStart(event)}>
      <button aria-label={`Settings (${comboText(props.settingsShortcut)})`} className="conn-gear" onClick={props.onOpenSettings} title={`Settings (${comboText(props.settingsShortcut)})`} type="button">
        <GearIcon size={17} />
      </button>
      <button className="conn-switcher" data-menu-anchor onClick={() => toggleMenu(switcherMenu())} ref={switcherRef} title="Switch connection" type="button">
        <DatabaseIcon />
        All connections
        <kbd>{comboText("Mod+O")}</kbd>
        <ChevronDownIcon size={12} />
      </button>
      {/* Outside the scrolling list so it stays in view however many tabs there are. */}
      <button aria-label="Add connection" className="conn-add" data-menu-anchor onClick={addMenu} title="Add or import connections" type="button">
        <PlusIcon size={15} />
      </button>
      <div
        className={`connection-tabs ${sort.sorting ? "sorting" : ""} ${sort.settling ? "settling" : ""}`}
        onWheel={(event) => {
          // A plain mouse wheel scrolls the bar sideways (a trackpad already sends horizontal deltas).
          const bar = event.currentTarget;
          if (event.deltaX === 0 && event.deltaY !== 0 && bar.scrollWidth > bar.clientWidth) bar.scrollLeft += event.deltaY;
        }}
        onMouseDown={(event) => event.target === event.currentTarget && props.onWindowDragStart(event)}
        ref={containerRef}
      >
      {props.tabs.map((tab, index) => {
        if (isGroup(tab)) return groupTab(tab, index);
        const connection = tab;
        const status = statusOf(connection.id);
        const active = connection.id === activeConnectionId;
        const prod = connection.env === "prod" && highlightProd;
        return (
          <div
            className={`conn-tab ${active ? "active" : ""} ${isConnectionIncomplete(connection) ? "invalid" : ""} ${sort.draggingId === connection.id ? "dragging" : ""} env-${connection.env || "none"} ${prod ? "prod-marked" : ""}`}
            data-sort-id={connection.id}
            key={connection.id}
            onContextMenu={(event) => {
              event.preventDefault();
              setMenu(connectionMenu(connection, event.clientX, event.clientY));
            }}
            onPointerDown={(event) => sort.onPointerDown(event, connection.id)}
            style={sort.styleOf(connection.id)}
            title={`${connection.host}:${connection.port} · ${connection.database} · ${STATUS_TEXT[status.state]}${status.error ? `: ${status.error.split("\n")[0]}` : ""}`}
          >
            <button
              aria-label={`${connection.name || "Unnamed"} (${comboText("Mod+" + (index + 1))})`}
              aria-pressed={active}
              className="conn-tab-main"
              onClick={() => props.onSelectTab(connection)}
              type="button"
            >
              <span className={`conn-dot ${status.state}`} />
              {connection.read_only ? (
                <span className="conn-lock" title="Read-only connection">
                  <LockIcon size={12} />
                </span>
              ) : null}
              <span className="conn-name">{tabLabel(connection)}</span>
              {connection.env ? <span className="env-tag">{connection.env}</span> : null}
            </button>
            <button
              aria-label={`Actions for ${connection.name || "Unnamed"}`}
              className="conn-more"
              data-menu-anchor
              onClick={(event) => {
                event.stopPropagation();
                const rect = event.currentTarget.getBoundingClientRect();
                toggleMenu(connectionMenu(connection, rect.left, rect.bottom + 6));
              }}
              title="Connection actions"
              type="button"
            >
              <DotsIcon />
            </button>
          </div>
        );
      })}
      </div>
      {isMac() ? null : <WindowControls />}
      {menu ? <ContextMenu items={menu.items} onClose={() => setMenu(null)} x={menu.x} y={menu.y} /> : null}
    </div>
  );
}
