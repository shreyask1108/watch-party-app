import type { ReactNode } from 'react';


export type PillTone = 'live' | 'neutral' | 'good' | 'warn' | 'muted';

export function StatusPill({ children, tone = 'neutral' }: { children: ReactNode; tone?: PillTone }) {
  return <span className={`pill pill-${tone}`}>{children}</span>;
}
