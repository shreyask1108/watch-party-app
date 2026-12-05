import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { vi } from 'vitest';
import type { CatalogPage, Me, MyParties } from '../../api/party';
import { ApiProvider, type Api, type Metrics } from '../../app/api';
import { AppRoutes } from '../../App';
import { useAuth } from '../../store/auth';
import { initialRoom, useRoom } from '../../store/room';
import { useToast } from '../../store/toast';

export const subscriber: Me = { userId: 'u_asha', displayName: 'Asha', isSubscriber: true, role: 'USER' };
export const nonSubscriber: Me = { userId: 'u_kabir', displayName: 'Kabir', isSubscriber: false, role: 'USER' };
export const admin: Me = { userId: 'u_admin', displayName: 'Admin', isSubscriber: false, role: 'ADMIN' };

export const catalog: CatalogPage = {
  items: [
    { id: 'bbb', title: 'Big Buck Bunny', durationMs: 634_584, posterUrl: 'https://p/bbb.jpg' },
    { id: 'sintel', title: 'Sintel', durationMs: 887_983, posterUrl: 'https://p/sintel.jpg' },
  ],
  nextCursor: null,
};

export const emptyParties: MyParties = { open: [], createdToday: 0, recent: [], feedbackDue: [] };

const unexpected = (name: string) => vi.fn(() => Promise.reject(new Error(`unexpected ${name}`)));

/** Admin metrics; every endpoint rejects unless the test overrides it. */
export function fakeMetrics(over: Partial<Metrics> = {}): Metrics {
  return {
    overview: unexpected('overview'),
    timeseries: unexpected('timeseries'),
    funnel: unexpected('funnel'),
    conversion: unexpected('conversion'),
    feedback: unexpected('feedback'),
    ...over,
  } as Metrics;
}

/** Every method rejects unless the test overrides it. */
export function fakeApi(over: Partial<Api> = {}): Api {
  return {
    register: unexpected('register'),
    login: unexpected('login'),
    me: unexpected('me'),
    catalog: vi.fn(() => Promise.resolve(catalog)),
    createParty: unexpected('createParty'),
    myParties: vi.fn(() => Promise.resolve(emptyParties)),
    invitePreview: unexpected('invitePreview'),
    join: unexpected('join'),
    reconnect: unexpected('reconnect'),
    chatHistory: vi.fn(() => Promise.resolve({ messages: [] })),
    leave: vi.fn(() => Promise.resolve()),
    playback: unexpected('playback'),
    submitFeedback: unexpected('submitFeedback'),
    reportCta: vi.fn(() => Promise.resolve()),
    subscribe: unexpected('subscribe'),
    metrics: fakeMetrics(),
    ...over,
  } as Api;
}

export function resetStores(me: Me | null = null): void {
  useAuth.setState({ token: me ? 'jwt' : null, me });
  useRoom.setState(initialRoom, true);
  useToast.setState({ message: null });
}

/** Shows the current location so tests can assert redirects. */
function Where() {
  const l = useLocation();
  return <output data-testid="where">{l.pathname + l.search}</output>;
}

export function renderApp(path: string, api: Api) {
  return render(
    <ApiProvider api={api}>
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes />
        <Where />
      </MemoryRouter>
    </ApiProvider>,
  );
}

export function renderWithRouter(ui: ReactNode, api: Api = fakeApi()) {
  return render(
    <ApiProvider api={api}>
      <MemoryRouter>
        <Routes>
          <Route path="*" element={ui} />
        </Routes>
      </MemoryRouter>
    </ApiProvider>,
  );
}
