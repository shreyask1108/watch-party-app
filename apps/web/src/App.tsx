import { useEffect, useState, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { ApiError } from './api/http';
import { ApiProvider, useApi, type Api } from './app/api';
import { AdminScreen } from './screens/AdminScreen';
import { CreateScreen } from './screens/CreateScreen';
import { HomeScreen } from './screens/HomeScreen';
import { InviteScreen } from './screens/InviteScreen';
import { LoginScreen } from './screens/LoginScreen';
import { PartyRoomScreen } from './screens/room/PartyRoomScreen';
import { TitleScreen } from './screens/TitleScreen';
import { useAuth } from './store/auth';

/** Loads `/v1/me` for a stored token; a rejected token signs out. */
function useMe(): 'ready' | 'loading' | 'error' {
  const api = useApi();
  const { token, me, setMe, signOut } = useAuth();
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!token || me) return;
    let live = true;
    api.me().then(
      (m) => live && setMe(m),
      (e: unknown) => {
        if (!live) return;
        if (e instanceof ApiError && e.status === 401) signOut();
        else setError(true);
      },
    );
    return () => {
      live = false;
    };
  }, [api, token, me, setMe, signOut]);
  if (!token || me) return 'ready';
  return error ? 'error' : 'loading';
}

/**
 * Signed-in USER routes. Admins are sent to `/admin`: a convenience only;
 * the party service's `403 ADMIN_ACCOUNT` is the real guard (005 §2).
 */
function UserOnly({ children, allowAnonymous = false }: { children: ReactNode; allowAnonymous?: boolean }) {
  const location = useLocation();
  const token = useAuth((s) => s.token);
  const me = useAuth((s) => s.me);
  const status = useMe();
  if (!token) {
    if (allowAnonymous) return children;
    return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  }
  if (status === 'error') return <Unavailable />;
  if (!me) return <p className="empty page">Loading…</p>;
  if (me.role === 'ADMIN') return <Navigate to="/admin" replace />;
  return children;
}

function AdminOnly({ children }: { children: ReactNode }) {
  const token = useAuth((s) => s.token);
  const me = useAuth((s) => s.me);
  const status = useMe();
  if (!token) return <Navigate to="/login?next=%2Fadmin" replace />;
  if (status === 'error') return <Unavailable />;
  if (!me) return <p className="empty page">Loading…</p>;
  if (me.role !== 'ADMIN') return <Navigate to="/" replace />;
  return children;
}

function Unavailable() {
  return <p className="empty page">Can&apos;t reach Watch Party right now. Refresh to try again.</p>;
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginScreen />} />
      <Route path="/" element={<UserOnly><HomeScreen /></UserOnly>} />
      <Route path="/create" element={<UserOnly><CreateScreen /></UserOnly>} />
      <Route path="/wp/:token" element={<UserOnly allowAnonymous><InviteScreen /></UserOnly>} />
      <Route path="/party/:id" element={<UserOnly><PartyRoomScreen /></UserOnly>} />
      <Route path="/content/:id" element={<UserOnly><TitleScreen /></UserOnly>} />
      <Route path="/admin" element={<AdminOnly><AdminScreen /></AdminOnly>} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

export function App({ api }: { api: Api }) {
  return (
    <ApiProvider api={api}>
      <BrowserRouter>
        <AppRoutes />
      </BrowserRouter>
    </ApiProvider>
  );
}
