import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Ticket } from "./workspace-model";

export type QueueCounts = Record<"mine" | "mine_all" | "working" | "waiting" | "invited" | "queue" | "unassigned" | "ai", number>;
export type QueuePage = {
  tickets: Ticket[];
  counts: QueueCounts;
  next_offset: number | null;
  has_more: boolean;
};
export const emptyQueueCounts: QueueCounts = { mine: 0, mine_all: 0, working: 0, waiting: 0, invited: 0, queue: 0, unassigned: 0, ai: 0 };
export const queuePath = (tab: string, group: string, offset = 0) =>
  `/queue?tab=${encodeURIComponent(tab)}&group=${encodeURIComponent(group)}&limit=50&offset=${offset}`;
export function mergeQueueTickets(previous: Ticket[], page: Ticket[]): Ticket[] {
  return [...new Map([...previous, ...page].map(ticket => [ticket.ticket_id, ticket])).values()];
}

type Requests = { get<T>(path: string): Promise<T> };
type Snapshot = { tickets: Ticket[]; counts: QueueCounts; next: number | null; loading: boolean; error: string };
const initial: Snapshot = { tickets: [], counts: emptyQueueCounts, next: null, loading: false, error: "" };

export function useQueue(requests: Requests, ready: boolean, tab: string, group: string, beforePublish?: () => void) {
  const beforePublishRef = useRef(beforePublish);
  useLayoutEffect(() => { beforePublishRef.current = beforePublish; }, [beforePublish]);
  const owner = useMemo(() => ({ requests, tab, group, active: false, generation: 0, depth: 1, loadedPages: 0, snapshot: initial, refresh: null as Promise<void> | null, more: null as Promise<void> | null }), [requests, tab, group]);
  const [state, setState] = useState({ owner, snapshot: initial });
  const actions = useMemo(() => {
    const publish = (snapshot: Snapshot) => {
      owner.snapshot = snapshot;
      setState({ owner, snapshot });
    };
    const load = (append: boolean): Promise<void> => {
      if (!ready || !owner.active) return Promise.resolve();
      if (!append && owner.refresh) return owner.refresh;
      if (append && (owner.refresh || owner.more || owner.snapshot.next === null)) return Promise.resolve();
      const generation = append ? owner.generation : ++owner.generation;
      const depth = append ? 1 : owner.depth;
      const isCurrent = () => owner.active && generation === owner.generation;
      let offset = append ? owner.snapshot.next! : 0;
      publish({ ...owner.snapshot, loading: true, error: "" });
      const pending = (async () => {
        let tickets: Ticket[] = [];
        for (let index = 0; index < depth; index++) {
          if (!isCurrent()) return;
          const page = await requests.get<QueuePage>(queuePath(tab, group, offset));
          if (!isCurrent()) return;
          const next = page.has_more ? page.next_offset : null;
          if (page.has_more && (next === null || !Number.isInteger(next) || next <= offset))
            throw new Error("Некорректная страница очереди");
          tickets = mergeQueueTickets(tickets, page.tickets);
          if (index + 1 === depth || next === null) {
            beforePublishRef.current?.();
            owner.loadedPages = append ? owner.loadedPages + 1 : index + 1;
            owner.depth = Math.max(owner.depth, owner.loadedPages);
            publish({ tickets: append ? mergeQueueTickets(owner.snapshot.tickets, tickets) : tickets, counts: page.counts, next, loading: false, error: "" });
            return;
          }
          offset = next;
        }
      })().catch((cause: unknown) => {
        if (!owner.active || generation !== owner.generation) return;
        publish({ ...owner.snapshot, loading: false, error: cause instanceof Error ? cause.message : "Не удалось загрузить очередь" });
      }).finally(() => {
        if (owner.refresh === pending) owner.refresh = null;
        if (owner.more === pending) owner.more = null;
      });
      if (append) owner.more = pending;
      else owner.refresh = pending;
      return pending;
    };
    return { refresh: () => load(false), loadMore: () => load(true) };
  }, [owner, requests, ready, tab, group]);
  useEffect(() => {
    owner.active = true;
    void actions.refresh();
    return () => {
      owner.active = false;
      owner.generation++;
      owner.refresh = null;
      owner.more = null;
    };
  }, [owner, actions]);
  return { ...(state.owner === owner ? state.snapshot : initial), ...actions };
}
