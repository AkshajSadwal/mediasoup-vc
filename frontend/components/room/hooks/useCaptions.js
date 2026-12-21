import { useEffect, useRef, useState } from "react";
import { applyCaption, matchesCaption } from "./captionState";

// Web Speech is a voluntary compatibility mode. Some browsers may send audio
// to their speech provider; this is disclosed in the meeting UI.
function startBrowserSpeech(scope, setView) {
  if (!scope.active || scope.mode !== "browser" || scope.recognition) return;
  if (!scope.audioEnabled || !scope.consent) {
    setView((prior) => ({ ...prior, status: "Browser captions are on. Enable microphone transcription and unmute to share your speech." }));
    return;
  }
  const Engine = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Engine) {
    setView((prior) => ({ ...prior, status: "Browser captions on (receive only). This browser cannot recognize your microphone." }));
    return;
  }
  const recognizer = new Engine();
  const streamId = crypto.randomUUID();
  let utteranceId = crypto.randomUUID();
  let sequence = 0;
  let lastPartial = 0;
  let failed = false;
  scope.recognition = recognizer;
  recognizer.continuous = true;
  recognizer.interimResults = true;
  recognizer.lang = "en-US";
  recognizer.onresult = (event) => {
    if (!scope.active || scope.recognition !== recognizer || !scope.audioEnabled || !scope.consent) return;
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      const text = result?.[0]?.transcript?.trim().slice(0, 500);
      if (!text) continue;
      if (!result.isFinal && Date.now() - lastPartial < 450) continue;
      if (!result.isFinal) lastPartial = Date.now();
      const payload = { final: Boolean(result.isFinal), text, streamId, utteranceId, sequence: ++sequence };
      void scope.media.ask("browser-caption-publish", payload).catch(() => undefined);
      if (result.isFinal) utteranceId = crypto.randomUUID();
    }
  };
  recognizer.onerror = ({ error }) => {
    if (["not-allowed", "service-not-allowed", "audio-capture", "network", "language-not-supported"].includes(error)) {
      failed = true;
      if (scope.active) setView((prior) => ({ ...prior,
        status: `Browser speech recognition stopped (${error}). You can still receive others' captions.` }));
    }
  };
  recognizer.onend = () => {
    if (scope.recognition !== recognizer) return;
    scope.recognition = null;
    if (!scope.active || !scope.audioEnabled || !scope.consent || failed) return;
    scope.restart = window.setTimeout(() => startBrowserSpeech(scope, setView), 900);
  };
  try {
    recognizer.start();
    setView((prior) => ({ ...prior, status: "Browser captions on. Speech from participants who enable browser captions will appear here." }));
  } catch {
    scope.recognition = null;
    setView((prior) => ({ ...prior, status: "Browser recognition could not start. You can still receive others' captions." }));
  }
}

function stopBrowserSpeech(scope) {
  clearTimeout(scope.restart);
  scope.restart = null;
  const recognizer = scope.recognition;
  scope.recognition = null;
  if (recognizer) {
    recognizer.onend = null;
    recognizer.onresult = null;
    recognizer.onerror = null;
    try { recognizer.abort(); } catch { /* already stopped */ }
  }
}

const eventFor = (mode) => mode === "browser" ? "browser-caption-subscribe" : "caption-subscribe";

export function useCaptions(media, audioEnabled = false) {
  const subscription = useRef(null);
  const [view, setView] = useState({});
  const [consent, setConsent] = useState({});
  if (view.media && view.media !== media) setView({});
  if (consent.media && consent.media !== media) setConsent({});

  const enabled = view.media === media && Boolean(view.mode);
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => {
      const cutoff = Date.now() - 8000;
      setView((prior) => {
        const entries = Object.entries(prior.entries || {});
        if (!entries.some(([, line]) => line.text && line.receivedAt < cutoff)) return prior;
        return { ...prior, entries: Object.fromEntries(entries.map(([id, line]) =>
          [id, line.receivedAt < cutoff ? { ...line, text: "" } : line])) };
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [enabled]);

  useEffect(() => {
    if (!media) return;
    const receive = (event) => {
      const scope = subscription.current;
      if (scope?.media !== media || !matchesCaption(event, {
        roomId: media.live.roomId, roomToken: media.token, subscription: scope.id,
      })) return;
      setView((prior) => prior.media === media ? { ...prior, entries: applyCaption(prior.entries, event) } : prior);
    };
    const unavailable = (event) => {
      const scope = subscription.current;
      if (scope?.media !== media || event.roomToken !== media.token || event.subscription !== scope.id) return;
      subscription.current = null;
      scope.active = false;
      setView({ media, status: "Captions unavailable", entries: {} });
    };
    media.socket.on("caption-update", receive);
    media.socket.on("caption-status", unavailable);
    return () => {
      const scope = subscription.current;
      if (scope?.media === media) {
        subscription.current = null;
        scope.active = false;
        stopBrowserSpeech(scope);
        if (!media.closed) void media.ask(eventFor(scope.mode), { enabled: false, subscription: scope.id }).catch(() => undefined);
      }
      media.socket.off("caption-update", receive);
      media.socket.off("caption-status", unavailable);
    };
  }, [media]);

  useEffect(() => {
    const scope = subscription.current;
    if (scope?.media !== media || scope.mode !== "browser") return;
    scope.audioEnabled = audioEnabled;
    if (audioEnabled && scope.consent) startBrowserSpeech(scope, setView);
    else stopBrowserSpeech(scope);
  }, [media, audioEnabled]);

  const toggle = async (mode) => {
    if (!media) return;
    const prior = subscription.current;
    if (prior?.media === media) {
      prior.active = false;
      subscription.current = null;
      stopBrowserSpeech(prior);
      setView({ media, entries: {} });
      setConsent((state) => state.media === media ? { ...state, browser: false } : state);
      await media.ask(eventFor(prior.mode), { enabled: false, subscription: prior.id }).catch(() => undefined);
      return;
    }
    const scope = { id: crypto.randomUUID(), media, audioEnabled, active: true, mode, consent: false, recognition: null };
    subscription.current = scope;
    setView({ media, mode, status: "Connecting to captions…", entries: {} });
    try {
      await media.ask(eventFor(mode), { enabled: true, subscription: scope.id });
      if (subscription.current !== scope) return;
      scope.ready = true;
      setView((priorView) => ({ ...priorView, ready: true, status: mode === "server" ?
        "English server captions are on." : "Browser captions are on. You can receive captions without sharing your microphone." }));
    } catch {
      if (subscription.current !== scope) return;
      subscription.current = null;
      setView({ media, status: "Captions unavailable", entries: {} });
    }
  };

  const setSpeakerConsent = async (mode, enabled) => {
    if (!media) return;
    const scope = subscription.current;
    if (mode === "browser" && (scope?.media !== media || scope.mode !== "browser" || !scope.ready)) return;
    if (mode === "browser" && !enabled) {
      scope.consent = false;
      stopBrowserSpeech(scope);
    }
    setConsent((prior) => ({ ...(prior.media === media ? prior : {}), media, busy: true, error: "" }));
    try {
      await media.ask("caption-consent", { mode, enabled });
      if (mode === "browser" && subscription.current === scope && scope.active) {
        scope.consent = enabled;
        if (enabled) startBrowserSpeech(scope, setView);
        else setView((prior) => ({ ...prior, status: "Browser captions are on. Microphone transcription is off." }));
      }
      const browserEnabled = enabled && subscription.current === scope && !!scope?.active;
      setConsent((prior) => prior.media === media ? { ...prior, busy: false,
        [mode]: mode === "server" ? enabled : browserEnabled,
      } : prior);
    } catch {
      setConsent((prior) => prior.media === media ? { ...prior, busy: false, error: "Could not update microphone transcription. Try again." } : prior);
    }
  };

  const visible = view.media === media ? view : {};
  const speaker = consent.media === media ? consent : {};
  return { toggle, setSpeakerConsent, status: visible.status, mode: visible.mode, ready: visible.ready,
    serverConsent: !!speaker.server, browserConsent: visible.mode === "browser" && !!speaker.browser,
    consentBusy: !!speaker.busy, consentError: speaker.error,
    lines: Object.entries(visible.entries || {}).filter(([, entry]) => entry.text)
      .sort((a, b) => b[1].receivedAt - a[1].receivedAt).slice(0, 2) };
}
