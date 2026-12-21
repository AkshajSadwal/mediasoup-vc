import ProfileImage from "@/components/ProfileImage";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { MicOff, Pin, PinOff, Presentation } from "lucide-react";

export const StreamElement = memo(function StreamElement({ stream, audio = false, onBlocked, onOrientationChange, sink, onSinkError }) {
  const ref = useRef(null);
  useEffect(() => {
    const element = ref.current;
    let current = true;
    if (audio && element?.setSinkId) void element.setSinkId(sink || "").catch(() => { if (current && sink) onSinkError?.(); });
    return () => { current = false; };
  }, [audio, sink, onSinkError]);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.srcObject = stream;
    // Camera tiles follow the actual decoded frame orientation. This also reacts
    // when a phone rotates during a call or a participant changes camera.
    const updateOrientation = () => {
      if (audio || !onOrientationChange) return;
      const { videoWidth: width, videoHeight: height } = element;
      if (width > 0 && height > 0) onOrientationChange(height > width ? "portrait" : "landscape");
    };
    if (!audio) {
      onOrientationChange?.("landscape");
      element.addEventListener("loadedmetadata", updateOrientation);
      element.addEventListener("resize", updateOrientation);
      updateOrientation();
    }
    element.play().catch((error) => { if (element.srcObject === stream && error.name === "NotAllowedError") onBlocked?.(); });
    return () => {
      element.removeEventListener("loadedmetadata", updateOrientation);
      element.removeEventListener("resize", updateOrientation);
      element.srcObject = null;
    };
  }, [stream, audio, onBlocked, onOrientationChange]);
  return audio ? <audio ref={ref} autoPlay /> : <video ref={ref} autoPlay playsInline muted />;
});

export function MeetingAudio({ items, sink, onSinkError }) {
  const container = useRef(null);
  const [blocked, setBlocked] = useState(false);
  const onBlocked = useCallback(() => setBlocked(true), []);
  const play = async () => {
    const result = await Promise.allSettled([...container.current.querySelectorAll("audio")].map((element) => element.play()));
    setBlocked(result.some(({ status }) => status === "rejected"));
  };
  return <>
    <div ref={container} className="hidden">{items.map(({ producerId, stream }) => <StreamElement key={producerId} audio stream={stream} onBlocked={onBlocked} sink={sink} onSinkError={onSinkError} />)}</div>
    {items.length > 0 && blocked && <button className="meeting-unblock-audio" onClick={play}>Enable meeting audio</button>}
  </>;
}

function Tile({ person, stream, presentation, pinned, onPin, onSpotlight, staged, speaking = false }) {
  const name = person?.name || "Participant";
  const [orientation, setOrientation] = useState("landscape");
  const updateOrientation = useCallback((value) => setOrientation((current) => current === value ? current : value), []);
  return (
    <div className={presentation ? "meeting-tile meeting-tile--presentation" : "meeting-tile"}
      data-orientation={stream ? orientation : "landscape"}
      data-speaking={speaking ? "true" : "false"}
      data-record-tile data-name={presentation ? name + " • Sharing screen" : name}>
      {stream ? <StreamElement stream={stream} onOrientationChange={updateOrientation} /> : <div className="meeting-avatar">
        {person?.avatarUrl ? <ProfileImage src={person.avatarUrl} size={108} /> : name.charAt(0).toUpperCase()}
      </div>}
      <div className="meeting-tile-caption">
        {!presentation && person?.audioEnabled === false && <span className="meeting-tile-muted" aria-label="Microphone off"><MicOff size={14} /></span>}
        <span title={name}>{name}{presentation ? " • Sharing screen" : ""}</span>
      </div>
      {!presentation && <div className="meeting-tile-actions">
        {onSpotlight && <button type="button" onClick={onSpotlight} aria-pressed={staged} title={staged ? "Remove spotlight" : "Spotlight for this room"} aria-label={(staged ? "Remove spotlight from " : "Spotlight for this room · ") + name}><Presentation size={16} /></button>}
        <button type="button" onClick={onPin} aria-pressed={pinned} title={pinned ? "Unpin " + name : "Pin " + name} aria-label={pinned ? "Unpin " + name : "Pin " + name}>
          {pinned ? <PinOff size={16} /> : <Pin size={16} />}
        </button>
      </div>}
    </div>
  );
}

export default function VideoGrid({ people, cameras, screen, board, spotlight, activeSpeaker, onSpotlight }) {
  const [pin, setPin] = useState(null);
  const [page, setPage] = useState(0);
  const pending = useRef(null);
  const pinned = people.find((person) => person.peerId === pin);
  const highlighted = people.find((person) => person.userId === spotlight);
  if (pin && !pinned) setPin(null);
  const presenting = Boolean(screen || board);
  const featured = !presenting && (pinned || highlighted);
  const stage = Boolean(presenting || featured);
  const limit = 4;
  const lastPage = Math.max(0, Math.ceil(people.length / limit) - 1);
  const currentPage = Math.min(page, lastPage);
  if (page !== currentPage) setPage(currentPage);

  // A second click can precede the first snapshot. Toggle the last intent,
  // while only the acknowledged room state determines the visible stage.
  const toggleSpotlight = async (person) => {
    const previous = pending.current ? pending.current.userId : spotlight;
    const intent = { userId: previous === person.userId ? null : person.userId, peerId: person.peerId };
    pending.current = intent;
    try { await onSpotlight(intent); }
    finally { if (pending.current === intent) pending.current = null; }
  };
  return (
    <section className="meeting-video-area" aria-label="Meeting stage">
      {!presenting && pinned && highlighted && pinned !== highlighted && <button className="meeting-return" onClick={() => setPin(null)}>Return to spotlight</button>}
      <div className="meeting-layout" data-record-layout data-solo={Boolean(featured && people.length === 1)}>
        {presenting && <div className="meeting-stage">
          {screen ? <Tile presentation person={screen.person} stream={screen.stream} /> : board}
        </div>}
        {/* Keep each peer under one stable parent, including the staged camera. */}
        <div className={stage ? "meeting-thumbnails" : "meeting-grid"} data-count={people.length}
          data-page-size={Math.min(limit, people.length - currentPage * limit)}>
          {people.map((person, index) => <div key={person.peerId}
            className={person === featured ? "meeting-cell meeting-stage" : "meeting-cell"}
            data-offpage={!stage && Math.floor(index / limit) !== currentPage}>
            <Tile person={person} stream={person.videoEnabled === false ? null : cameras.get(person.peerId)}
              pinned={person === pinned} staged={person === highlighted} speaking={person.userId === activeSpeaker}
              onPin={() => setPin((current) => current === person.peerId ? null : person.peerId)}
              onSpotlight={onSpotlight ? () => toggleSpotlight(person) : null} />
          </div>)}
        </div>
      </div>
      {!stage && lastPage > 0 && <nav className="meeting-paging" aria-label="Participant pages">
        <button disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Previous</button>
        <span>{currentPage + 1} / {lastPage + 1}</span>
        <button disabled={currentPage >= lastPage} onClick={() => setPage(currentPage + 1)}>Next</button>
      </nav>}
    </section>
  );
}
