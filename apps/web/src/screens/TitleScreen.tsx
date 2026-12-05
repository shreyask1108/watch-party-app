import { useEffect, useState } from 'react';
import { useLocation, useParams } from 'react-router';
import type { CatalogItem } from '../api/party';
import { useApi } from '../app/api';
import { formatTime } from '../app/format';
import { AppHeader } from './Header';

/** What the holdout card hands over, so the page shows before the catalog answers. */
interface Known {
  id: string;
  title: string;
  posterUrl: string;
}

function knownFrom(state: unknown, id: string): Known | null {
  if (state === null || typeof state !== 'object' || !('content' in state)) return null;
  const c = state.content as Partial<Known> | null;
  return c && c.id === id && typeof c.title === 'string'
    ? { id, title: c.title, posterUrl: typeof c.posterUrl === 'string' ? c.posterUrl : '' }
    : null;
}

/** Catalog pages to read looking for one title, at most (20 per page, 003 §9c). */
const MAX_PAGES = 25;

/**
 * `/content/:id` (005 §8d): where the holdout's plain content link lands.
 * Poster, title and duration from the catalog; the regular player is
 * outside this submission. No party UI.
 */
export function TitleScreen() {
  const { id = '' } = useParams();
  const location = useLocation();
  const api = useApi();
  const [known] = useState(() => knownFrom(location.state, id));
  const [item, setItem] = useState<CatalogItem | null>(null);
  const [lookup, setLookup] = useState<'loading' | 'done' | 'failed'>('loading');

  useEffect(() => {
    let live = true;
    const find = async () => {
      let cursor: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await api.catalog(cursor);
        const hit = res.items.find((i) => i.id === id);
        if (hit) return hit;
        if (!res.nextCursor) return null;
        cursor = res.nextCursor;
      }
      return null;
    };
    find().then(
      (hit) => {
        if (!live) return;
        setItem(hit);
        setLookup('done');
      },
      () => live && setLookup('failed'),
    );
    return () => {
      live = false;
    };
  }, [api, id]);

  const title = item?.title ?? known?.title ?? null;
  const posterUrl = item?.posterUrl || known?.posterUrl || null;

  return (
    <>
      <AppHeader />
      <main className="page">
        {title ? (
          <article className="card title-page">
            {posterUrl && <img className="title-poster" src={posterUrl} alt="" />}
            <div className="title-info">
              <h1>{title}</h1>
              {item && <p className="meta">{formatTime(item.durationMs)}</p>}
              <p className="lede">Watch it in the JioHotstar app.</p>
            </div>
          </article>
        ) : lookup === 'loading' ? (
          <p className="empty">Loading…</p>
        ) : lookup === 'failed' ? (
          <p className="empty">Couldn&apos;t load this title. Refresh to try again.</p>
        ) : (
          <p className="empty">This title isn&apos;t available.</p>
        )}
      </main>
    </>
  );
}
