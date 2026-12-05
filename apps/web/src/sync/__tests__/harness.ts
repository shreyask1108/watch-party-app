import type { ClientStatus, PartyState } from '@watch-party/protocol';
import { FakeClock } from '../clock';
import { derivePosition } from '../position';
import { SyncEngine, type EngineOutbound, type ServerClock } from '../SyncEngine';
import { FakePlayer, type FakePlayerOptions } from './FakePlayer';

/** A ServerClock with a fixed, known offset; ClockSync is tested on its own. */
export class FakeServerClock implements ServerClock {
  resyncs = 0;
  private synced: Promise<void> = Promise.resolve();

  constructor(
    private readonly clock: FakeClock,
    public offsetMs = 0,
  ) {}

  serverNow(): number {
    return this.clock.now() + this.offsetMs;
  }

  whenSynced(): Promise<void> {
    return this.synced;
  }

  /** Make `whenSynced` pend until the returned function is called. */
  holdSync(): () => void {
    let release!: () => void;
    this.synced = new Promise((resolve) => (release = resolve));
    return release;
  }

  async resyncOnce(): Promise<void> {
    this.resyncs++;
  }
}

export interface HarnessOptions {
  offsetMs?: number;
  baseMaxHeight?: number | null;
  player?: FakePlayerOptions;
  resolveSource?: (contentId: string) => Promise<string>;
}

export function setup(opts: HarnessOptions = {}) {
  const clock = new FakeClock();
  const player = new FakePlayer(clock, opts.player);
  const serverClock = new FakeServerClock(clock, opts.offsetMs ?? 0);
  const sent: EngineOutbound[] = [];
  const engine = new SyncEngine({
    clock,
    scheduler: clock,
    player,
    clockSync: serverClock,
    send: (m) => sent.push(m),
    resolveSource: opts.resolveSource ?? (async (id) => `https://cdn.test/${id}.m3u8`),
    baseMaxHeight: opts.baseMaxHeight === undefined ? 720 : opts.baseMaxHeight,
  });
  engine.start();

  let seq = 0;
  const h = {
    clock,
    player,
    serverClock,
    engine,
    sent,
    serverNow: () => serverClock.serverNow(),
    /** A full PartyState; anchored "now" in server time and seq-incremented by default. */
    state(over: Partial<PartyState> = {}): PartyState {
      seq = Math.max(seq + 1, (over.seq ?? 0));
      return {
        status: 'PLAYING',
        contentId: 'bbb',
        durationMs: 3_600_000,
        positionMs: 0,
        anchorAt: serverClock.serverNow(),
        seq,
        hostUserId: 'u_host',
        capacity: 20,
        hostAbsentSince: null,
        graceDeadline: null,
        positionAtHostDisconnect: null,
        ...over,
      };
    },
    /** Where the party is right now, per the formula. */
    derived(s: PartyState): number {
      return derivePosition(s, serverClock.serverNow());
    },
    statuses(): ClientStatus[] {
      return sent.flatMap((m) => (m.type === 'STATUS' ? [m.state] : []));
    },
    commands() {
      return sent.flatMap((m) => (m.type === 'CMD' ? [m] : []));
    },
    /** Join a playing party and let positioning and buffering settle. */
    async joinPlaying(over: Partial<PartyState> = {}, settleMs = 10_000): Promise<PartyState> {
      const s = h.state({ positionMs: 600_000, ...over });
      engine.applySnapshot(s);
      await clock.advance(settleMs);
      return s;
    },
  };
  return h;
}

export type Harness = ReturnType<typeof setup>;
