import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useApi } from '../../app/api';
import { deviceId, deviceLabel } from '../../party/device';
import { endedToast } from '../../party/errors';
import { inviteTokenFor, rememberInviteToken, takeTicket } from '../../party/inviteTokens';
import { PartySession } from '../../party/PartySession';
import type { SocketLike } from '../../realtime/WsClient';
import { initialRoom, useRoom } from '../../store/room';
import { useToast } from '../../store/toast';
import { SystemClock } from '../../sync/clock';
import { HlsPlayerAdapter, type TrackList } from '../../sync/HlsPlayerAdapter';
import { RoomView, type Media } from './RoomView';

const NO_TRACKS: TrackList = { audio: [], subtitles: [], audioId: -1, subtitleId: -1 };

/**
 * `/party/:id`: owns the `<video>`, its adapter, and the session; renders
 * `RoomView` from the room store.
 */
export function PartyRoomScreen() {
  const { id = '' } = useParams();
  const api = useApi();
  const navigate = useNavigate();
  const showToast = useToast((s) => s.show);
  const room = useRoom();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [inviteToken] = useState(() => inviteTokenFor(id));
  // Taken once per mount; StrictMode's re-run reuses it (state survives).
  const [initialTicket] = useState(() => takeTicket(id));
  const [session, setSession] = useState<PartySession | null>(null);
  const [adapter, setAdapter] = useState<HlsPlayerAdapter | null>(null);
  const [partyTitle, setPartyTitle] = useState<string | null>(null);
  const [media, setMedia] = useState<Media>({ positionMs: 0, durationMs: 0, autoplayMuted: false });
  const [tracks, setTracks] = useState<TrackList>(NO_TRACKS);

  useEffect(() => {
    const video = videoRef.current;
    if (!inviteToken || !video) return;
    useRoom.setState(initialRoom, true);
    const player = new HlsPlayerAdapter(video);
    const s = new PartySession({
      api,
      partyId: id,
      inviteToken,
      deviceId: deviceId(),
      deviceLabel: deviceLabel(),
      initialTicket,
      player,
      clock: new SystemClock(),
      createSocket: (url) => new WebSocket(url) as unknown as SocketLike,
      random: Math.random,
      store: { get: useRoom.getState, set: (p) => useRoom.setState(p) },
      onJoined: () => rememberInviteToken(id, inviteToken),
    });
    s.start();
    setSession(s);
    setAdapter(player);
    const onVisible = () => {
      if (document.visibilityState === 'visible') s.onVisible();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      s.stop();
      player.destroy();
    };
  }, [api, id, inviteToken, initialTicket]);

  // The party's own name comes from the public preview; the snapshot doesn't carry it.
  useEffect(() => {
    if (!inviteToken) return;
    api.invitePreview(inviteToken).then((p) => setPartyTitle(p.title), () => undefined);
  }, [api, inviteToken]);

  // Media position and tracks for the controls; the engine never reads these.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !adapter) return;
    const update = () =>
      setMedia({
        positionMs: video.currentTime * 1000,
        durationMs: Number.isFinite(video.duration) ? video.duration * 1000 : 0,
        autoplayMuted: adapter.autoplayMuted,
      });
    const events = ['timeupdate', 'durationchange', 'volumechange', 'seeked', 'emptied'];
    events.forEach((e) => video.addEventListener(e, update));
    const unsubTracks = adapter.onTracksChanged(() => {
      setTracks(adapter.tracks());
      update();
    });
    return () => {
      events.forEach((e) => video.removeEventListener(e, update));
      unsubTracks();
    };
  }, [adapter]);

  // Leaving the room: ENDED goes home with a toast (005 §8.8); LEFT goes home quietly (005 §9).
  useEffect(() => {
    if (room.phase === 'ended') {
      showToast(room.failure ?? endedToast(room.endReason, room.you?.isHost === true));
      navigate('/', { replace: true });
    } else if (room.phase === 'left') {
      navigate('/', { replace: true });
    }
  }, [room.phase, room.failure, room.endReason, room.you, navigate, showToast]);

  if (!inviteToken) {
    return (
      <main className="center-page">
        <section className="card">
          <p>Open the invite link again to rejoin this party.</p>
          <Link to="/" className="btn btn-secondary">Go home</Link>
        </section>
      </main>
    );
  }

  return (
    <RoomView
      room={room}
      partyTitle={partyTitle}
      inviteUrl={`${window.location.origin}/wp/${inviteToken}`}
      media={media}
      tracks={tracks}
      player={<video ref={videoRef} className="video" playsInline />}
      actions={{
        play: () => session?.hostPlay(),
        pause: () => session?.hostPause(),
        seek: (ms) => session?.hostSeek(ms),
        selectContent: (contentId) => session?.selectContent(contentId),
        endParty: () => session?.endParty(),
        leave: () => {
          void api.leave(id).finally(() => {
            session?.stop();
            navigate('/', { replace: true });
          });
        },
        takeOver: () => session?.takeOver(),
        dismissNotice: () => session?.dismissNotice(),
        unmute: () => adapter?.unmute(),
        retryPlayback: () => session?.retryPlayback(),
        selectAudio: (trackId) => adapter?.selectAudio(trackId),
        selectSubtitle: (trackId) => adapter?.selectSubtitle(trackId),
      }}
    />
  );
}
