// Payload types come straight from the server (type-only import, erased at
// build time; server/types.ts has no imports and no runtime code). The web
// used to keep a hand-copied mirror that had already drifted (audit M17:
// unlinkedPrs lacked the queue fields).
import type {
  PrRef, NewComment, Item, StatusGroup, QueueEntry, PrLogEntry, Snapshot, FiledCard,
  ReviewRequest, UnlinkedPr, DoneCard, ActivityEntry,
} from '../../server/types.ts';

export type { PrRef, NewComment, Item, StatusGroup, QueueEntry, PrLogEntry, FiledCard, ReviewRequest, UnlinkedPr, DoneCard, ActivityEntry };
export type DashboardData = Snapshot;
