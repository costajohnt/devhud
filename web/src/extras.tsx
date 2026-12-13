import type { DashboardData } from './types.js';

export function Extras({ data }: { data: DashboardData }) {
  return (
    <>
      {data.unlinkedPrs.length > 0 && (
        <section class="pr-section">
          <div class="pr-section-header">
            <span class="pr-section-dot muted" />
            <span class="pr-section-title">Unlinked PRs</span>
            <span class="pr-section-count">{data.unlinkedPrs.length}</span>
          </div>
          {data.unlinkedPrs.map(p => (
            <div key={p.url} class="pr-row">
              <a class="pr-row-id" href={p.url} target="_blank" rel="noopener noreferrer">{p.repo}#{p.number}</a>
              <span class="pr-row-title">{p.title}</span>
            </div>
          ))}
        </section>
      )}
      {data.recentActivity.length > 0 && (
        <div class="recent-activity">
          <h3 class="recent-activity-title">Recent Activity (Last 7 Days)</h3>
          {(['merged', 'closed', 'comment'] as const).map(type => {
            const entries = data.recentActivity.filter(e => e.type === type);
            if (!entries.length) return null;
            const groupLabel = type === 'merged' ? 'Merged' : type === 'closed' ? 'Closed' : 'Comments';
            const badgeLabel = type === 'merged' ? 'Merged' : type === 'closed' ? 'Closed' : 'Comment';
            return (
              <div key={type} class="recent-activity-section">
                <h4 class={`recent-activity-section-title recent-activity-section-title--${type}`}>
                  {groupLabel} ({entries.length})
                </h4>
                <div class="recent-activity-items">
                  {entries.map(e => (
                    <div key={`${e.type}-${e.url}-${e.date}`} class="recent-activity-item">
                      <span class={`recent-activity-badge recent-activity-badge--${type}`}>{badgeLabel}</span>
                      <span class="recent-activity-item-title">{e.label}</span>
                      <a class="recent-activity-link" href={e.url} target="_blank" rel="noopener noreferrer">
                        {e.url.replace(/^https?:\/\/(www\.)?(github\.com|[^/]+\.atlassian\.net)\//, '')}
                      </a>
                      <span class="recent-activity-date">{new Date(e.date).toLocaleDateString()}</span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
