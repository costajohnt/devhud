import type { QueueEntry } from './types.ts';

// What an entry looked like when acked (State.entryAcks, #203): any change
// its source makes to the event, time, title or detail brings it back.
export const entryFingerprint = (e: QueueEntry): string => JSON.stringify([e.eventId ?? null, e.at, e.title, e.detail]);

// Drops the entries acked by id that still look as they did when acked.
export const hideAckedEntries = (entries: QueueEntry[], acks: Record<string, string> | undefined): QueueEntry[] =>
  acks ? entries.filter(e => !Object.hasOwn(acks, e.id) || acks[e.id] !== entryFingerprint(e)) : entries;

// Keeps the acks whose entry is still in the queue. Pass the queue only
// when every source fetched: an entry missing because its fetch failed
// must keep its ack.
export const pruneEntryAcks = (acks: Record<string, string> | undefined, queue: readonly QueueEntry[]): void => {
  if (!acks) return;
  const live = new Set(queue.map(e => e.id));
  for (const id of Object.keys(acks)) if (!live.has(id)) delete acks[id];
};
