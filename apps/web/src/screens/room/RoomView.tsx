import type { Participant, PartyStatus, ReactionId } from '@watch-party/protocol';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { formatTime, PRESENCE_LABEL, STATUS_LABEL } from '../../app/format';
import { AvatarChip } from '../../components/AvatarChip';
import { DangerButton, PrimaryButton, SecondaryButton } from '../../components/Buttons';
import { CatalogPicker } from '../../components/CatalogPicker';
import { ChatPanel } from '../../components/ChatPanel';
import { ErrorBanner } from '../../components/ErrorBanner';
import { ReactionBar, ReactionLayer } from '../../components/ReactionBar';
import { StatusPill } from '../../components/StatusPill';
import type { RoomState } from '../../store/room';
import type { TrackList } from '../../sync/HlsPlayerAdapter';
import { ContentEndedPanel } from './ContentEndedPanel';

/** Drift under this reads as "in sync" (product target, 001 §7). */
export const IN_SYNC_MS = 500;
export const SKIP_MS = 10_000;

export interface Media {
  positionMs: number;
  durationMs: number;
  autoplayMuted: boolean;
}

export interface RoomActions {
  play(): void;
  pause(): void;
  seek(ms: number): void;
  selectContent(contentId: string): void;
  endParty(): void;
  leave(): void;
  takeOver(): void;
  dismissNotice(): void;
  unmute(): void;
  retryPlayback(): void;
  selectAudio(id: number): void;
  selectSubtitle(id: number): void;
  sendChat(text: string): void;
  retryChat(clientMsgId: string): void;
  loadMoreChat(): void;
  react(id: ReactionId): void;
  mute(userId: string, muted: boolean): void;
  kick(userId: string): void;
  jumpBack(): void;
  dismissJumpBack(): void;
}

export interface RoomViewProps {
  room: RoomState;
  partyTitle: string | null;
  /** Null until the first ticket arrives. */
  inviteUrl: string | null;
  media: Media;
  tracks: TrackList;
  /** The `<video>` element; always mounted so the player survives state changes. */
  player: ReactNode;
  actions: RoomActions;
}

export function readyCount(participants: Participant[]): number {
  return participants.filter((p) => p.ready).length;
}

/**
 * The party room (005 §8). One component; LOBBY, READY, PLAYING/PAUSED and
 * CONTENT_ENDED are states of it. Controls come only from the live
 * snapshot's `you.isHost` (005 §2, §8.2).
 */
export function RoomView({ room, partyTitle, inviteUrl, media, tracks, player, actions }: RoomViewProps) {
  const [debug, setDebug] = useState(false);
  const [copied, setCopied] = useState(false);
  const isHost = room.you?.isHost === true;
  const status = room.state?.status ?? null;
  const host = room.participants.find((p) => p.isHost);
  const hostName = host?.displayName || 'the host';
  const me = room.participants.find((p) => p.userId === room.you?.userId);

  return (
    <div className="room">
      <header className="room-header">
        <Link to="/" className="logo">Watch Party</Link>
        <div className="room-title">
          <h1>{partyTitle ?? room.content?.title ?? 'Watch party'}</h1>
          <span className="meta">{isHost ? "You're hosting" : `Hosted by ${hostName}`}</span>
        </div>
        <span className="meta" aria-label="Participants">
          {room.participants.length} of {room.state?.capacity ?? '—'}
        </span>
        <SecondaryButton
          disabled={!inviteUrl}
          onClick={() => inviteUrl && void navigator.clipboard?.writeText(inviteUrl).then(() => setCopied(true))}
        >
          {copied ? 'Link copied' : 'Copy invite link'}
        </SecondaryButton>
        <button type="button" className="link" aria-pressed={debug} onClick={() => setDebug((d) => !d)}>
          Debug
        </button>
        {room.you &&
          (isHost ? (
            <DangerButton
              onClick={() => {
                if (window.confirm('End the party for everyone?')) actions.endParty();
              }}
            >
              End party
            </DangerButton>
          ) : (
            <SecondaryButton onClick={actions.leave}>Leave party</SecondaryButton>
          ))}
      </header>

      <ErrorBanner message={room.notice} onDismiss={actions.dismissNotice} />
      {room.connection === 'reconnecting' && room.phase === 'live' && (
        <div className="banner">Reconnecting…</div>
      )}
      {!isHost && room.state?.graceDeadline != null && room.state.status !== 'ENDED' && (
        <HostAbsentBanner deadline={room.state.graceDeadline} offsetMs={room.view?.offsetMs ?? 0} hostName={hostName} />
      )}
      {isHost && room.jumpBackMs !== null && status !== 'LOBBY' && status !== 'READY' && status !== 'ENDED' && (
        <div className="banner" role="status">
          Welcome back.{' '}
          <PrimaryButton onClick={actions.jumpBack}>Jump back to {formatTime(room.jumpBackMs)}</PrimaryButton>{' '}
          <button type="button" className="link" onClick={actions.dismissJumpBack}>Dismiss</button>
        </div>
      )}

      <div className="room-body">
        <main className="room-main">
          <div className="player-slot">
            {player}
            <MainOverlay room={room} isHost={isHost} hostName={hostName} actions={actions} />
            <ReactionLayer bursts={room.bursts} />
            {debug && <DebugOverlay room={room} />}
          </div>

          {(status === 'PLAYING' || status === 'PAUSED' || status === 'READY') && (
            <div className="transport">
              <SyncPill room={room} />
              {isHost ? (
                <HostControls
                  status={status}
                  media={media}
                  ready={readyCount(room.participants)}
                  total={room.participants.length}
                  actions={actions}
                />
              ) : (
                <>
                  <StatusPill tone="muted">Only {hostName} controls playback</StatusPill>
                  <span className="time">
                    {formatTime(media.positionMs)} / {formatTime(media.durationMs || room.state?.durationMs || 0)}
                  </span>
                </>
              )}
              {media.autoplayMuted && (
                <SecondaryButton onClick={actions.unmute}>Tap to unmute</SecondaryButton>
              )}
              <TrackMenu tracks={tracks} actions={actions} />
            </div>
          )}
          {room.view?.struggling && (
            <div className="banner banner-error" role="alert">
              Connection struggling. Chat still works.{' '}
              <button type="button" className="link" onClick={actions.retryPlayback}>Retry</button>
            </div>
          )}
          <ReactionBar onReact={actions.react} disabled={room.phase !== 'live'} />
        </main>

        <aside className="room-aside">
          <ParticipantList room={room} actions={actions} />
          <ChatPanel
            log={room.chat}
            youId={room.you?.userId ?? null}
            youName={me?.displayName ?? 'you'}
            disabledReason={
              me?.muted ? "You're muted in this party" : room.phase !== 'live' ? 'Connecting…' : null
            }
            hasMore={room.chatHasMore}
            loading={room.chatLoading}
            onSend={actions.sendChat}
            onRetry={actions.retryChat}
            onLoadMore={actions.loadMoreChat}
          />
        </aside>
      </div>

      {/* Joins and leaves: quiet, bottom, no focus or sound (plan 007). */}
      <ul className="presence-toasts" aria-live="polite" aria-label="Arrivals and departures">
        {room.presenceToasts.map((t) => (
          <li key={t.key} className="presence-toast">{t.text}</li>
        ))}
      </ul>
      <PhaseDialog room={room} actions={actions} />
    </div>
  );
}

function MainOverlay(props: { room: RoomState; isHost: boolean; hostName: string; actions: RoomActions }) {
  const { room, isHost, hostName, actions } = props;
  const [picking, setPicking] = useState(false);
  const status = room.state?.status;
  const picker = (
    <div className="overlay-picker">
      <h2>Choose what to watch</h2>
      <CatalogPicker
        selectedId={room.state?.contentId ?? null}
        error={room.contentError}
        onPick={(item) => {
          actions.selectContent(item.id);
          setPicking(false);
        }}
      />
    </div>
  );

  if (!room.state) return <div className="overlay"><p>Joining…</p></div>;
  switch (status) {
    case 'LOBBY':
      return (
        <div className="overlay">
          {isHost ? picker : <p>Waiting for {hostName} to choose something to watch</p>}
        </div>
      );
    case 'READY':
      return (
        <div className="overlay overlay-poster">
          {room.content && <img src={room.content.posterUrl} alt="" className="overlay-image" />}
          <div className="overlay-caption">
            <h2>{room.content?.title ?? 'Up next'}</h2>
            {isHost && !picking && (
              <button type="button" className="link" onClick={() => setPicking(true)}>Change title</button>
            )}
          </div>
          {isHost && picking && picker}
        </div>
      );
    case 'CONTENT_ENDED':
      return (
        <div className="overlay overlay-ended">
          <p>That&apos;s the end — {isHost ? 'you' : hostName} can pick something else or end the party.</p>
          {isHost &&
            (picking ? picker : <PrimaryButton onClick={() => setPicking(true)}>Pick something else</PrimaryButton>)}
          <ContentEndedPanel partyId={room.partyId} />
        </div>
      );
    default:
      return null;
  }
}

/** Seconds left of the host's grace window, counted down locally from graceDeadline (002 §7.3, AC-7). */
export function graceLeftMs(deadline: number, localNow: number, offsetMs: number): number {
  return Math.max(0, deadline - (localNow + offsetMs));
}

function HostAbsentBanner(props: { deadline: number; offsetMs: number; hostName: string }) {
  const { deadline, offsetMs, hostName } = props;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  // Whole seconds, rounded up: "0:00" only once time is really up.
  const left = Math.ceil(graceLeftMs(deadline, now, offsetMs) / 1000) * 1000;
  return (
    <div className="banner banner-warn" role="status" aria-label="Host away">
      {hostName} lost connection. Playback continues — the party ends in {formatTime(left)} unless they&apos;re back.
    </div>
  );
}

function HostControls(props: {
  status: PartyStatus;
  media: Media;
  ready: number;
  total: number;
  actions: RoomActions;
}) {
  const { status, media, ready, total, actions } = props;
  // Debounced seek: the bar moves locally while dragging; SEEK goes on release (001 §11).
  const [drag, setDrag] = useState<number | null>(null);
  const duration = media.durationMs;
  const shown = drag ?? media.positionMs;
  const commit = () => {
    if (drag !== null) actions.seek(drag);
    setDrag(null);
  };
  const skip = (delta: number) => actions.seek(Math.min(Math.max(0, media.positionMs + delta), duration || Infinity));
  const playing = status === 'PLAYING';
  const hint =
    status === 'READY' && ready < total
      ? `${ready} of ${total} have buffered — starting now, the rest join already in sync`
      : undefined;

  return (
    <div className="host-controls" role="group" aria-label="Playback controls">
      <button type="button" className="btn btn-icon" onClick={() => skip(-SKIP_MS)} aria-label="Back 10 seconds">
        −10s
      </button>
      {playing ? (
        <PrimaryButton onClick={actions.pause}>Pause</PrimaryButton>
      ) : (
        <PrimaryButton onClick={actions.play} title={hint} aria-describedby={hint ? 'play-hint' : undefined}>
          {status === 'READY' ? 'Play for everyone' : 'Play'}
        </PrimaryButton>
      )}
      <button type="button" className="btn btn-icon" onClick={() => skip(SKIP_MS)} aria-label="Forward 10 seconds">
        +10s
      </button>
      <input
        type="range"
        className="seek"
        aria-label="Seek"
        min={0}
        max={Math.max(1, Math.round(duration))}
        step={1000}
        value={Math.round(Math.min(shown, duration || shown))}
        disabled={status === 'READY' || duration === 0}
        onChange={(e) => setDrag(Number(e.target.value))}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={() => setDrag(null)}
      />
      <span className="time">
        {formatTime(shown)} / {formatTime(duration)}
      </span>
      {hint && (
        <span id="play-hint" className="sr-only">
          {hint}
        </span>
      )}
    </div>
  );
}

function SyncPill({ room }: { room: RoomState }) {
  const view = room.view;
  if (!view) return null;
  if (view.buffering) return <StatusPill tone="warn">Buffering…</StatusPill>;
  if (room.state?.status !== 'PLAYING' && room.state?.status !== 'PAUSED') return null;
  const drift = Math.round(Math.abs(view.driftMs));
  // This client's own drift; a party-wide spread needs plan 007's heartbeats (005 §8b).
  return drift < IN_SYNC_MS ? (
    <StatusPill tone="good">In sync · {drift} ms</StatusPill>
  ) : (
    <StatusPill tone="warn">Catching up · {drift} ms</StatusPill>
  );
}

function ParticipantList({ room, actions }: { room: RoomState; actions: RoomActions }) {
  const isHost = room.you?.isHost === true;
  const status = room.state?.status;
  // `ready` means nothing before there's content to be ready for (005 §8.3).
  const showReady = status === 'READY';
  return (
    <section className="panel" aria-label="People">
      <h2 className="panel-title">
        People · {room.participants.length} of {room.state?.capacity ?? '—'}
      </h2>
      {showReady && (
        <p className="meta" aria-label="Ready count">
          {readyCount(room.participants)} of {room.participants.length} ready
        </p>
      )}
      <ul className="people">
        {room.participants.map((p) => (
          <li key={p.userId} className="person">
            <AvatarChip
              userId={p.userId}
              name={p.displayName}
              isHost={p.isHost}
              presence={p.presence}
              subtitle={
                (p.muted ? 'Muted · ' : '') +
                (showReady ? (p.ready ? 'Ready' : 'Loading…') : status === 'LOBBY' ? presenceInLobby(p) : PRESENCE_LABEL[p.presence])
              }
              subtitleColor={p.presence === 'CONNECTED' ? undefined : '#D99A1E'}
            />
            {/* Host moderation (005 §8.2): never on themselves, never for participants. */}
            {isHost && p.userId !== room.you?.userId && (
              <span className="moderation">
                <button
                  type="button"
                  className="link"
                  aria-label={`${p.muted ? 'Unmute' : 'Mute'} ${p.displayName}`}
                  onClick={() => actions.mute(p.userId, !p.muted)}
                >
                  {p.muted ? 'Unmute' : 'Mute'}
                </button>
                <button
                  type="button"
                  className="link danger"
                  aria-label={`Remove ${p.displayName}`}
                  onClick={() => {
                    if (window.confirm(`Remove ${p.displayName} from the party? They won't be able to rejoin.`)) {
                      actions.kick(p.userId);
                    }
                  }}
                >
                  Remove
                </button>
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function presenceInLobby(p: Participant): string {
  return p.presence === 'CONNECTED' ? 'Here' : PRESENCE_LABEL[p.presence];
}

function DebugOverlay({ room }: { room: RoomState }) {
  const v = room.view;
  return (
    <dl className="debug" aria-label="Debug">
      <dt>status</dt>
      <dd>{room.state ? STATUS_LABEL[room.state.status] : '—'}</dd>
      <dt>drift</dt>
      <dd>{v ? `${Math.round(v.driftMs)} ms` : '—'}</dd>
      <dt>offset</dt>
      <dd>{v ? `${Math.round(v.offsetMs)} ms` : '—'}</dd>
      <dt>seq</dt>
      <dd>{room.lastSeq ?? '—'}</dd>
      <dt>buffering</dt>
      <dd>{v?.buffering ? 'yes' : 'no'}</dd>
      <dt>socket</dt>
      <dd>{room.connection}</dd>
    </dl>
  );
}

/** Subtitle and audio choices are this viewer's own; nothing is sent (product spec §5). */
function TrackMenu({ tracks, actions }: { tracks: TrackList; actions: RoomActions }) {
  if (tracks.audio.length < 2 && tracks.subtitles.length === 0) return null;
  return (
    <div className="tracks">
      {tracks.audio.length > 1 && (
        <label>
          <span className="sr-only">Audio</span>
          <select value={tracks.audioId} onChange={(e) => actions.selectAudio(Number(e.target.value))}>
            {tracks.audio.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {tracks.subtitles.length > 0 && (
        <label>
          <span className="sr-only">Subtitles</span>
          <select value={tracks.subtitleId} onChange={(e) => actions.selectSubtitle(Number(e.target.value))}>
            <option value={-1}>Subtitles off</option>
            {tracks.subtitles.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}

function PhaseDialog({ room, actions }: { room: RoomState; actions: RoomActions }) {
  let body: ReactNode;
  switch (room.phase) {
    case 'conflict':
    case 'handoff':
      body = (
        <>
          <p>
            You&apos;re watching on {room.conflictLabel ?? 'another device'}
            {room.phase === 'handoff' ? ' now' : ''} — continue here?
          </p>
          <div className="row">
            <PrimaryButton onClick={actions.takeOver}>Continue here</PrimaryButton>
            <Link to="/" className="btn btn-secondary">Go home</Link>
          </div>
        </>
      );
      break;
    case 'kicked':
      body = (
        <>
          <p>You were removed from this party.</p>
          <Link to="/" className="btn btn-secondary">Go home</Link>
        </>
      );
      break;
    case 'failed':
      body = (
        <>
          <p>{room.failure}</p>
          <Link to="/" className="btn btn-secondary">Go home</Link>
        </>
      );
      break;
    default:
      return null;
  }
  return (
    <div className="dialog-backdrop">
      <div className="card dialog" role="dialog" aria-modal="true">
        {body}
      </div>
    </div>
  );
}
