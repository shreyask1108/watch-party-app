import { useState, type ReactNode } from 'react';
import type { DateRange } from '../api/metrics';
import { defaultRange, MAX_RANGE_DAYS, rangeError } from './admin/format';
import { ConversionPage, FeedbackPage, ForbiddenContext, FunnelsPage, OverviewPage, TrendsPage } from './admin/pages';
import { AppHeader } from './Header';

export const GRAFANA_URL: string = import.meta.env.VITE_GRAFANA_URL || 'http://localhost:3000';

const PAGES = {
  Overview: OverviewPage,
  Trends: TrendsPage,
  Funnels: FunnelsPage,
  Conversion: ConversionPage,
  Feedback: FeedbackPage,
} as const;

type PageName = keyof typeof PAGES;

/**
 * `/admin` (005 §8c, 004 §8.4): aggregates from the analytics service. The
 * route guard is a convenience; the API's ADMIN check is the control, and its
 * `403` turns the page into "Admins only".
 */
export function AdminScreen() {
  const [page, setPage] = useState<PageName>('Overview');
  const [draft, setDraft] = useState<DateRange>(() => defaultRange());
  const [forbidden, setForbidden] = useState(false);
  const invalid = rangeError(draft);
  // Pages keep showing the last valid range while the inputs are mid-edit.
  const [range, setRange] = useState<DateRange>(draft);
  const edit = (next: DateRange) => {
    setDraft(next);
    if (!rangeError(next)) setRange(next);
  };

  let body: ReactNode;
  if (forbidden) {
    body = <p className="empty" role="alert">Admins only</p>;
  } else {
    const Page = PAGES[page];
    body = (
      <>
        <div className="admin-toolbar">
          <div className="row" role="tablist" aria-label="Dashboard pages">
            {(Object.keys(PAGES) as PageName[]).map((name) => (
              <button
                key={name}
                type="button"
                role="tab"
                aria-selected={name === page}
                className={`tab ${name === page ? 'active' : ''}`}
                onClick={() => setPage(name)}
              >
                {name}
              </button>
            ))}
          </div>
          <fieldset className="range">
            <legend className="sr-only">Date range, at most {MAX_RANGE_DAYS} days</legend>
            <label className="inline-field">
              <span>From</span>
              <input type="date" value={draft.from} max={draft.to} onChange={(e) => edit({ ...draft, from: e.target.value })} />
            </label>
            <label className="inline-field">
              <span>To</span>
              <input type="date" value={draft.to} min={draft.from} onChange={(e) => edit({ ...draft, to: e.target.value })} />
            </label>
          </fieldset>
        </div>
        {invalid && <p className="field-error" role="alert">{invalid}</p>}
        <div role="tabpanel" aria-label={page}>
          <ForbiddenContext.Provider value={() => setForbidden(true)}>
            <Page key={page} range={range} />
          </ForbiddenContext.Provider>
        </div>
      </>
    );
  }

  return (
    <>
      <AppHeader />
      <main className="page admin">
        <div className="admin-head">
          <h1>Watch Party metrics</h1>
          <a href={GRAFANA_URL} target="_blank" rel="noreferrer">
            Engineering SLIs in Grafana
          </a>
        </div>
        {body}
      </main>
    </>
  );
}
