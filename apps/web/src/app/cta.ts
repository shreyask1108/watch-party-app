import { useEffect, useRef, useState } from 'react';
import type { CtaSurface } from '../api/party';
import { useAuth } from '../store/auth';
import { useApi, type Api } from './api';

/**
 * Client-reported CTA events (003 §9f) are analytics, never in the user's
 * way: a failed report is dropped, not retried or shown.
 */
function report(api: Api, surface: CtaSurface, action: 'SHOWN' | 'CLICKED', partyId: string | null): void {
  api.reportCta(partyId ? { surface, action, partyId } : { surface, action }).catch(() => undefined);
}

export type SubscribeState = 'idle' | 'busy' | 'done' | 'error';

/**
 * A subscribe CTA: reports `cta_shown` once per mount while `shown`, and on
 * click reports `cta_clicked`, then starts the mock subscription (003 §9e)
 * and marks the signed-in user a subscriber.
 */
export function useSubscribeCta(surface: CtaSurface, partyId: string | null, shown: boolean) {
  const api = useApi();
  const [state, setState] = useState<SubscribeState>('idle');
  const reported = useRef(false);

  useEffect(() => {
    if (!shown || reported.current) return;
    reported.current = true; // StrictMode runs effects twice; report one impression
    report(api, surface, 'SHOWN', partyId);
  }, [api, surface, partyId, shown]);

  const subscribe = async () => {
    report(api, surface, 'CLICKED', partyId);
    setState('busy');
    try {
      await api.subscribe();
      const me = useAuth.getState().me;
      if (me) useAuth.getState().setMe({ ...me, isSubscriber: true });
      setState('done');
    } catch {
      setState('error');
    }
  };

  return { state, subscribe };
}
