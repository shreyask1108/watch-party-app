import { create } from 'zustand';
import type { Me, Session } from '../api/party';
import { readItem, writeItem } from '../app/storage';

const TOKEN_KEY = 'wp.token';

export interface AuthState {
  token: string | null;
  me: Me | null;
  signIn(session: Session): void;
  setMe(me: Me): void;
  signOut(): void;
}

export const useAuth = create<AuthState>((set) => ({
  token: readItem(TOKEN_KEY),
  me: null,
  signIn: (session) => {
    writeItem(TOKEN_KEY, session.token);
    set({ token: session.token, me: null });
  },
  setMe: (me) => set({ me }),
  signOut: () => {
    writeItem(TOKEN_KEY, null);
    set({ token: null, me: null });
  },
}));
