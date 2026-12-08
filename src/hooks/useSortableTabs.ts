import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent, type RefObject } from "react";

/** Pixels the pointer has to travel before a press becomes a drag, so clicks stay clicks. */
const DRAG_THRESHOLD = 4;
/** Distance from a list edge that scrolls the list while dragging. */
const EDGE = 40;
const SETTLE_MS = 160;

interface Slot {
  id: string;
  /** Position in the list's scrolled content. */
  left: number;
  width: number;
}

interface Drag {
  id: string;
  from: number;
  to: number;
  /** Offset of the dragged tab from its own place. */
  dx: number;
  /** How far the other tabs slide to make room. */
  shift: number;
  slots: Slot[];
  /** Dropped: the tab glides into its new place before the order changes. */
  settling: boolean;
}

interface Press {
  id: string;
  pointerId: number;
  startX: number;
  startScroll: number;
  clientX: number;
  started: boolean;
}

/**
 * Pointer driven reordering of a horizontal list. Items carry data-sort-id. While a tab is dragged
 * the others slide aside to show where it lands; the order changes only on drop.
 */
export function useSortableTabs(listRef: RefObject<HTMLElement | null>, onMove: (fromId: string, toId: string) => void) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const press = useRef<Press | null>(null);
  const dragRef = useRef<Drag | null>(null);
  dragRef.current = drag;
  const onMoveRef = useRef(onMove);
  onMoveRef.current = onMove;
  const cleanup = useRef<() => void>(() => undefined);

  const measure = (list: HTMLElement): Slot[] => {
    const box = list.getBoundingClientRect();
    return [...list.querySelectorAll<HTMLElement>("[data-sort-id]")].map((el) => {
      const rect = el.getBoundingClientRect();
      return { id: el.dataset.sortId!, left: rect.left - box.left + list.scrollLeft, width: rect.width };
    });
  };

  /** Recomputes where the dragged tab would land for the current pointer position. */
  const update = useCallback(() => {
    const list = listRef.current;
    const p = press.current;
    const d = dragRef.current;
    if (!list || !p || !d || d.settling) return;
    const own = d.slots[d.from];
    const first = d.slots[0];
    const last = d.slots[d.slots.length - 1];
    const raw = p.clientX - p.startX + (list.scrollLeft - p.startScroll);
    const dx = Math.min(Math.max(raw, first.left - own.left), last.left + last.width - own.left - own.width);
    // The leading edge decides: a wide tab passes a narrow one once it covers half of it.
    const edge = dx < 0 ? own.left + dx : own.left + dx + own.width;
    const to = d.slots.filter((slot, index) => index !== d.from && slot.left + slot.width / 2 < edge).length;
    const next = { ...d, dx, to };
    dragRef.current = next;
    setDrag(next);
  }, [listRef]);

  const finish = useCallback((commit: boolean) => {
    cleanup.current();
    const d = dragRef.current;
    press.current = null;
    if (!d) return;
    const to = commit ? d.to : d.from;
    const own = d.slots[d.from];
    const target = d.slots[to];
    // Moving right, the tab ends where the slot it replaces ends.
    const landing = to > d.from ? target.left + target.width - own.width : target.left;
    const settled = { ...d, to, dx: landing - own.left, settling: true };
    dragRef.current = settled;
    setDrag(settled);
    window.setTimeout(() => {
      // One render: the new order arrives as the transforms go away, with transitions off.
      dragRef.current = null;
      setDrag(null);
      if (to !== d.from) onMoveRef.current(d.id, d.slots[to].id);
    }, SETTLE_MS);
  }, []);

  useEffect(() => () => cleanup.current(), []);

  const onPointerDown = (event: PointerEvent<HTMLElement>, id: string) => {
    const list = listRef.current;
    if (event.button !== 0 || !list || dragRef.current) return;
    press.current = { id, pointerId: event.pointerId, startX: event.clientX, startScroll: list.scrollLeft, clientX: event.clientX, started: false };
    let frame = 0;

    const autoScroll = () => {
      const p = press.current;
      if (!p?.started) return;
      const box = list.getBoundingClientRect();
      const speed = p.clientX < box.left + EDGE ? -(box.left + EDGE - p.clientX) / 3 : p.clientX > box.right - EDGE ? (p.clientX - box.right + EDGE) / 3 : 0;
      if (speed !== 0) {
        list.scrollLeft += speed;
        update();
      }
      frame = requestAnimationFrame(autoScroll);
    };

    const move = (e: globalThis.PointerEvent) => {
      const p = press.current;
      if (!p || e.pointerId !== p.pointerId) return;
      p.clientX = e.clientX;
      if (!p.started) {
        if (Math.abs(e.clientX - p.startX) < DRAG_THRESHOLD) return;
        const slots = measure(list);
        const from = slots.findIndex((slot) => slot.id === p.id);
        if (from < 0) return;
        p.started = true;
        const gap = parseFloat(getComputedStyle(list).columnGap) || 0;
        const initial: Drag = { id: p.id, from, to: from, dx: 0, shift: slots[from].width + gap, slots, settling: false };
        dragRef.current = initial;
        setDrag(initial);
        frame = requestAnimationFrame(autoScroll);
      }
      e.preventDefault();
      update();
    };
    const up = (e: globalThis.PointerEvent) => {
      const p = press.current;
      if (!p || e.pointerId !== p.pointerId) return;
      if (!p.started) {
        cleanup.current();
        press.current = null;
        return;
      }
      // The press ended a drag: the click that follows must not select the tab.
      const swallow = (c: MouseEvent) => {
        c.stopPropagation();
        c.preventDefault();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
      finish(true);
    };
    const cancel = (e: globalThis.PointerEvent) => {
      if (press.current?.started) finish(false);
      else if (e.pointerId === press.current?.pointerId) {
        cleanup.current();
        press.current = null;
      }
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !press.current?.started) return;
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, { capture: true });
    cleanup.current = () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, { capture: true });
      cleanup.current = () => undefined;
    };
  };

  /** Inline style that moves a tab during a drag. */
  const styleOf = (id: string): CSSProperties | undefined => {
    if (!drag) return undefined;
    const index = drag.slots.findIndex((slot) => slot.id === id);
    if (index < 0) return undefined;
    if (index === drag.from) return { transform: `translateX(${drag.dx}px)` };
    if (drag.from < drag.to && index > drag.from && index <= drag.to) return { transform: `translateX(${-drag.shift}px)` };
    if (drag.to < drag.from && index >= drag.to && index < drag.from) return { transform: `translateX(${drag.shift}px)` };
    return undefined;
  };

  return {
    /** Id of the tab being dragged. */
    draggingId: drag?.id ?? null,
    sorting: drag !== null,
    settling: drag?.settling ?? false,
    styleOf,
    onPointerDown,
  };
}
