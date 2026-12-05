import { useEffect, useState } from 'react';
import type { CatalogItem } from '../api/party';
import { useApi } from '../app/api';
import { formatTime } from '../app/format';

/**
 * Titles the caller could pick (003 §9c), 20 per page. Used by the create
 * form and by the host in the room. A refused pick shows its reason next to
 * that title, not as a popup (005 §9).
 */
export function CatalogPicker(props: {
  onPick(item: CatalogItem): void;
  selectedId?: string | null;
  error?: { contentId: string; message: string } | null;
}) {
  const api = useApi();
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  const fetchPage = (from: string | null) =>
    api.catalog(from).then(
      (page) => {
        setItems((prev) => (from ? [...prev, ...page.items] : page.items));
        setCursor(page.nextCursor);
      },
      () => setFailed(true),
    );

  const load = (from: string | null) => {
    setLoading(true);
    setFailed(false);
    void fetchPage(from).finally(() => setLoading(false));
  };

  // First page on mount; state updates happen when the request settles.
  useEffect(() => {
    void fetchPage(null).finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per mount
  }, [api]);

  return (
    <div className="catalog">
      <ul className="catalog-list">
        {items.map((item) => (
          <li key={item.id}>
            <button
              type="button"
              className={`catalog-item ${props.selectedId === item.id ? 'selected' : ''}`}
              onClick={() => props.onPick(item)}
              aria-pressed={props.selectedId === item.id}
            >
              <img src={item.posterUrl} alt="" className="catalog-poster" loading="lazy" />
              <span className="catalog-title">{item.title}</span>
              <span className="catalog-meta">{formatTime(item.durationMs)}</span>
            </button>
            {props.error?.contentId === item.id && <p className="field-error">{props.error.message}</p>}
          </li>
        ))}
      </ul>
      {loading && <p className="empty">Loading titles…</p>}
      {failed && (
        <p className="field-error">
          Couldn&apos;t load titles. <button type="button" className="link" onClick={() => load(cursor)}>Try again</button>
        </p>
      )}
      {!loading && cursor && (
        <button type="button" className="link" onClick={() => load(cursor)}>
          More titles
        </button>
      )}
    </div>
  );
}
