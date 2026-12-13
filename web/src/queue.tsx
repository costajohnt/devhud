import type { DashboardData, QueueEntry } from './types.js';
import { ago } from './board.js';

// Rank pill (server/reasons.ts): red for changes requested, QA rejected and
// red CI, blue for the FYI rank, amber between.
const rankPill = (p: number) => ({ text: `P${p}`, cls: `pill ${p <= 2 ? 'pill--red' : p >= 7 ? 'pill--blue' : 'pill--amber'}` });

function QueueText({ e }: { e: QueueEntry }) {
  return (
    <span class="queue-text">
      <span class="pr-row-title">{e.title}</span>
      {e.detail && <span class="queue-detail">{e.detail}</span>}
    </span>
  );
}

// The card an entry opens, or null (#178). Entries saved before cardKey
// existed fall back to kind: no kind (pre review requests) or 'card' = key.
const cardOf = (e: QueueEntry): string | null => e.cardKey !== undefined ? e.cardKey : e.kind !== 'pr' ? e.key : null;

// Needs Attention (#172): what needs the developer right now, across every
// in-flight card, ranked. Server-built (server/queue.ts); this only renders
// it. "Done" acks just that entry, so the card's other entries stay put; a
// newer event brings it back.
export function QueuePanel({ data, onSelect, act, actionInFlight }: {
  data: DashboardData;
  onSelect: (key: string) => void;
  act: (body: object) => Promise<unknown>;
  actionInFlight: boolean;
}) {
  const queue = data.needsAttention;
  return (
    <section id="queue" class="pr-section queue" aria-labelledby="queue-title">
      <div class="pr-section-header">
        <span class={`pr-section-dot ${queue.length ? 'red' : 'muted'}`} />
        <h2 id="queue-title" class="pr-section-title">Needs Attention</h2>
        <span class="pr-section-count">{queue.length}</span>
      </div>
      {queue.length === 0 ? (
        <p class="queue-empty">Nothing needs you right now.</p>
      ) : (
        <ol class="queue-list">
          {queue.map(e => { const cardKey = cardOf(e); return (
            <li key={e.id} class="pr-row queue-row">
              <span class={rankPill(e.priority).cls}>{rankPill(e.priority).text}</span>
              {cardKey ? (
                <button type="button" class="pr-row-main queue-main" onClick={() => onSelect(cardKey)} title={e.summary}>
                  <span class="pr-row-id">{cardKey}</span>
                  <QueueText e={e} />
                </button>
              ) : (
                // No card to open a detail panel for: the row goes to the PR.
                <a class="pr-row-main queue-main" href={e.url} target="_blank" rel="noopener noreferrer" title={e.summary}>
                  <QueueText e={e} />
                </a>
              )}
              <span class="pr-row-age">{ago(e.at)}</span>
              <a class="queue-link" href={e.url} target="_blank" rel="noopener noreferrer" aria-label={`Open: ${e.title}`}>Open</a>
              <button
                type="button"
                class="queue-done"
                disabled={actionInFlight}
                onClick={() => { void act({ type: 'ack', key: e.key, reason: e.reason }); }}
                aria-label={`Done: ${e.title}`}
              >
                Done
              </button>
            </li>
          ); })}
        </ol>
      )}
    </section>
  );
}
