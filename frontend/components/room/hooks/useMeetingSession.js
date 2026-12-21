import { useCallback, useEffect, useRef, useState } from "react";
import { io } from "socket.io-client";
import { getSession } from "next-auth/react";
import { captureInput, inputConstraints, mediaPreferences, saveMediaPreferences } from "./mediaDevices";
import { request, RoomMedia } from "./roomMedia";

const socketOrigin = process.env.NEXT_PUBLIC_SOCKET_URL || process.env.NEXT_PUBLIC_BACKEND_URL || "";

async function captureDevices(audio, video, userId) {
  const prefs = mediaPreferences(userId);
  const mic = inputConstraints("audio", prefs.audio);
  const camera = inputConstraints("video", prefs.video, prefs.quality);
  const devices = navigator.mediaDevices;
  try { return await devices.getUserMedia({ audio: audio && mic.audio, video: video && camera.video }); }
  catch (error) {
    if (!["NotFoundError", "NotReadableError", "OverconstrainedError"].includes(error.name)) throw error;
    const sources = await Promise.allSettled([
      ...(video ? [captureInput("video", prefs.video, prefs.quality, true)] : []),
      ...(audio ? [captureInput("audio", prefs.audio, null, true)] : []),
    ]);
    const tracks = sources.flatMap((source) => source.status === "fulfilled" ? source.value.getTracks() : []);
    if (!tracks.length) throw error;
    return new MediaStream(tracks);
  }
}

function readTeamToken(meetingId) {
  const key = "rauma-team:" + meetingId;
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const token = fragment.get("team");
  if (token !== null) {
    try { sessionStorage.setItem(key, token); } catch { return token; }
    history.replaceState(history.state, "", window.location.pathname + window.location.search);
  }
  try { return sessionStorage.getItem(key) ?? undefined; } catch { return undefined; }
}

export function useMeetingSession({ meetingId, userId, token, authReady, router, notify }) {
  const latestToken = useRef(token);
  const hasToken = Boolean(token);
  const connection = useRef(null);
  const capture = useRef(null);
  const screen = useRef(null);
  const cameraTrack = useRef(null);
  const mediaIntent = useRef({ audio: null, video: null });
  const switches = useRef({});
  const [rawVideoTrack, setRawVideoTrack] = useState(null);
  const screenAttempt = useRef(null);
  const current = useRef(null);
  const [media, setMedia] = useState(null);
  const [camera, setCamera] = useState(null);
  const [mic, setMic] = useState(null);
  const [display, setDisplay] = useState(null);
  const [audioEnabled, setAudio] = useState(true);
  const [videoEnabled, setVideo] = useState(true);
  const [remote, setRemote] = useState([]);
  const [participants, setParticipants] = useState([]);
  const [self, setSelf] = useState(null);
  const [live, setLive] = useState(null);
  const [chat, setChat] = useState([]);
  const [activeSpeaker, setActiveSpeaker] = useState(null);
  const [reaction, setReaction] = useState(null);

  const ask = useCallback((event, data) => {
    if (!current.current) return Promise.reject(new Error("Waiting for the meeting connection."));
    return current.current.ask(event, data);
  }, []);

  const stopScreen = useCallback(async (signal = true, expected = screen.current) => {
    if (!expected || screen.current !== expected) return;
    screen.current = null;
    expected.getTracks().forEach((track) => track.stop());
    setDisplay(null);
    const room = current.current;
    if (signal && room && !room.closed) {
      await Promise.allSettled([room.stopSource("screen-audio"), room.stopSource("screen-video")]);
    } else if (room) {
      for (const source of ["screen-audio", "screen-video"]) {
        room.producers.get(source)?.close();
        room.producers.delete(source);
      }
    }
  }, []);

  // Disabling a video track does not reliably switch off a physical webcam.
  // Release the raw capture, any background-effects output, and its producer.
  const releaseCamera = useCallback((room = current.current) => {
    switches.current.video = null; // Cancel any in-flight camera selection.
    const tracks = capture.current?.getVideoTracks() || [];
    for (const track of tracks) {
      capture.current.removeTrack(track);
      track.stop();
    }
    if (cameraTrack.current && !tracks.includes(cameraTrack.current)) cameraTrack.current.stop();
    cameraTrack.current = null;
    setCamera(null);
    setRawVideoTrack(null);
    if (room && !room.closed) void room.stopSource("camera").catch(() => undefined);
  }, []);

  const startScreen = async () => {
    if (screenAttempt.current) return;
    const room = current.current;
    if (!room?.send) return notify("Wait for the meeting to connect.");
    if (room.live?.features.screen === false) return notify("The host has restricted screen sharing.");
    if (room.live?.presenter && !screen.current) return notify("Someone is already presenting in this room.");
    if (!navigator.mediaDevices?.getDisplayMedia) return notify("Screen sharing is unavailable in this browser or context.");
    const attempt = {};
    screenAttempt.current = attempt;
    let next;
    try {
      next = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      if (room !== current.current || room.closed) return next.getTracks().forEach((track) => track.stop());
      await stopScreen();
      if (room.closed) return next.getTracks().forEach((track) => track.stop());
      const track = next.getVideoTracks()[0];
      if (!track || track.readyState === "ended") return next.getTracks().forEach((item) => item.stop());
      screen.current = next;
      track.addEventListener("ended", () => { void stopScreen(true, next); }, { once: true });
      await room.produce("screen-video", track);
      if (screen.current !== next || room.closed) {
        if (!room.closed) await room.stopSource("screen-video");
        return;
      }
      setDisplay(next);
      try {
        await room.produce("screen-audio", next.getAudioTracks()[0]);
        if (screen.current !== next && !room.closed) await room.stopSource("screen-audio");
      } catch (error) {
        next.getAudioTracks().forEach((item) => item.stop());
        if (!room.closed) notify(error.message);
      }
    } catch (error) {
      if (next) await stopScreen(true, next);
      if (error.name !== "NotAllowedError" && !room.closed) notify(error.message);
    } finally {
      if (screenAttempt.current === attempt) screenAttempt.current = null;
    }
  };

  const replaceCamera = useCallback(async (track, expectedRaw) => {
    const room = current.current;
    if (!room || room.closed) throw new Error("The camera is disconnected.");
    if (expectedRaw && capture.current?.getVideoTracks()[0] !== expectedRaw) throw new Error("The camera source changed.");
    track.enabled = room.videoEnabled;
    const producer = room.producers.get("camera");
    if (producer) await producer.replaceTrack({ track });
    else if (room.videoEnabled) await room.produce("camera", track);
    if (room !== current.current || (expectedRaw && capture.current?.getVideoTracks()[0] !== expectedRaw)) throw new Error("The camera connection changed.");
    cameraTrack.current = track;
    setCamera(new MediaStream([track]));
  }, []);

  const watchDevice = useCallback((kind, track) => {
    track.addEventListener("ended", () => {
      const stream = capture.current;
      if (!stream?.getTracks().includes(track)) return;
      stream.removeTrack(track);
      const room = current.current;
      if (kind === "video") { setRawVideoTrack(null); setCamera(null); cameraTrack.current = null; }
      else setMic(null);
      if (!room || room.closed) return;
      void room.ask(kind === "audio" ? "audio-state" : "video-state", { enabled: false }).catch(() => undefined);
      void room.stopSource(kind === "audio" ? "microphone" : "camera").catch(() => undefined);
      notify(kind === "audio" ? "Microphone disconnected. Choose an input in microphone settings." : "Camera disconnected. Choose a camera in camera settings.");
    }, { once: true });
  }, [notify]);

  const changeInput = async (kind, id, quality, restore = false) => {
    const room = current.current;
    if (!room?.send) throw new Error("Wait for the meeting media to connect.");
    const key = kind === "audio" ? "microphone" : "camera";
    if (room.live?.features[key] === false) throw new Error("The host has restricted this input.");
    // Changing the saved camera/quality while off must not acquire the webcam.
    // A user can explicitly start a temporary local preview from settings.
    if (kind === "video" && !room.videoEnabled) {
      switches.current.video = null;
      saveMediaPreferences(userId, { video: id || "", ...(quality ? { quality } : {}) });
      return;
    }
    const revision = {};
    switches.current[kind] = revision;
    const stream = await captureInput(kind, id, quality, restore);
    const track = stream.getTracks()[0];
    const valid = () => current.current === room && !room.closed && switches.current[kind] === revision;
    if (!track) throw new Error("The browser did not provide an input track.");
    try {
      if (!valid()) return track.stop();
      track.enabled = kind === "audio" ? room.audioEnabled : room.videoEnabled;
      const existing = room.producers.get(key);
      if (existing) await existing.replaceTrack({ track });
      else if (track.enabled) await room.produce(key, track);
      if (!valid() || (kind === "video" && !room.videoEnabled)) {
        if (kind === "video" && !room.videoEnabled) void room.stopSource("camera").catch(() => undefined);
        return track.stop();
      }
      track.enabled = kind === "audio" ? room.audioEnabled : room.videoEnabled;
      capture.current ??= new MediaStream();
      for (const previous of capture.current.getTracks()) if (previous.kind === kind) {
        capture.current.removeTrack(previous);
        previous.stop();
      }
      capture.current.addTrack(track);
      watchDevice(kind, track);
      if (kind === "audio") setMic(new MediaStream([track]));
      else {
        cameraTrack.current = track;
        setCamera(new MediaStream([track]));
        setRawVideoTrack(track);
      }
      saveMediaPreferences(userId, { [kind]: track.getSettings().deviceId ?? id, ...(kind === "video" && quality ? { quality } : {}) });
    } catch (error) { track.stop(); throw error; }
  };

  useEffect(() => {
    if (latestToken.current === token) return;
    latestToken.current = token;
    const socket = connection.current;
    if (token && socket?.connected) socket.timeout(5000).emit("auth-renew", { token }, (error, ack) => {
      if (error || !ack?.ok) notify("Could not renew the meeting connection. It will reconnect when needed.");
    });
    if (token && socket && !socket.connected && !socket.active && socket.dataReconnectAllowed) socket.connect();
  }, [token, notify]);

  useEffect(() => {
    if (!authReady) return;
    let disposed = false;
    const admission = new AbortController();
    const releaseCapture = () => {
      capture.current?.getTracks().forEach((track) => track.stop());
      capture.current = null;
      cameraTrack.current = null;
      setCamera(null); setMic(null); setRawVideoTrack(null);
    };
    let gen = 0;
    let socket;
    let reactionTimer;
    let permissionPrompt;
    const route = `/room/${meetingId}`;
    let teamToken = readTeamToken(meetingId);
    const clearRoom = (reason) => {
      const room = current.current;
      let finalized;
      if (room) {
        finalized = room.recording?.onLeaving(reason);
        room.close();
      }
      current.current = null;
      setMedia(null); setRemote([]); setParticipants([]); setSelf(null); setLive(null); setChat([]); setReaction(null); setActiveSpeaker(null);
      clearTimeout(reactionTimer);
      screenAttempt.current = null;
      void stopScreen(false);
      return finalized;
    };
    const begin = async () => {
      if (!hasToken || !latestToken.current) return router.replace(`/login?callbackUrl=${encodeURIComponent(route)}`);
      const check = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}`, {
        signal: admission.signal,
        headers: { Authorization: `Bearer ${latestToken.current}` },
      });
      if (disposed) return;
      if (check.ok && !(await check.json()).open) {
        if (!disposed) router.replace(`/waiting/${meetingId}`);
        return;
      }
      if (!check.ok && check.status !== 404) throw new Error(`Meeting check failed (${check.status}).`);
      if (disposed) return;
      socket = io(`${socketOrigin}/mediasoup`, {
        path: "/socket.io", auth: (send) => send({ token: latestToken.current }), autoConnect: false,
      });
      connection.current = socket;
      let replaced = false;

      const join = async () => {
        const generation = ++gen;
        let mediaReady = false;
        const valid = () => !disposed && generation === gen && socket.connected;
        try {
          const response = await request(socket, "joinRoom", { roomName: meetingId, teamToken });
          if (!valid()) return;
          teamToken = undefined;
          try { sessionStorage.removeItem("rauma-team:" + meetingId); } catch { /* storage is optional */ }
          const room = new RoomMedia(socket, response.live.roomToken, setRemote);
          current.current = room;
          room.audioEnabled = response.self.audioEnabled;
          room.videoEnabled = response.self.videoEnabled;
          setLive(room.mergeSnapshot(response.live)); setSelf(response.self); setParticipants(response.participants); setChat(response.chat);
          setActiveSpeaker(response.activeSpeaker);
          setAudio(response.self.audioEnabled);
          setVideo(response.self.videoEnabled);
          if (!room.videoEnabled) releaseCamera(room);
          const existing = await room.load(response.rtpCapabilities);
          if (!valid()) return;
          if (mediaIntent.current.audio === false && room.audioEnabled) await room.ask("audio-state", { enabled: false });
          if (mediaIntent.current.video === false && room.videoEnabled) await room.ask("video-state", { enabled: false });
          if (!valid()) return;
          mediaIntent.current = { audio: room.audioEnabled, video: room.videoEnabled };
          for (const signal of existing) void room.subscribe(signal);
          setMedia(room);
          mediaReady = true;

          if (permissionPrompt) await permissionPrompt.catch(() => undefined);
          if (!valid()) return;
          const needsInput = (kind) => !capture.current?.getTracks().some(
            (track) => track.kind === kind && track.readyState === "live");
          const needAudio = room.audioEnabled && needsInput("audio");
          const needVideo = room.videoEnabled && needsInput("video");
          if ((needAudio || needVideo) && navigator.mediaDevices?.getUserMedia) {
            permissionPrompt = captureDevices(needAudio, needVideo, userId).then((stream) => {
              // Device selections and moderation can change while a permission prompt is open.
              for (const track of stream.getTracks()) {
                const enabled = track.kind === "video" ? room.videoEnabled : room.audioEnabled;
                if (!valid() || !enabled || !needsInput(track.kind)) {
                  track.stop();
                  continue;
                }
                capture.current ??= new MediaStream();
                capture.current.addTrack(track);
                watchDevice(track.kind, track);
              }
            }).finally(() => { permissionPrompt = null; });
            try { await permissionPrompt; }
            catch (error) {
              if (!valid()) return;
              notify(error.name === "NotAllowedError"
                ? "Camera or microphone access was denied. You can still receive meeting media."
                : "Check your camera and microphone settings. You can still receive meeting media.");
            }
          }
          if (!valid()) return;
          // A denied prompt or partial capture must not advertise a live device.
          for (const kind of ["audio", "video"]) {
            if (room[kind + "Enabled"] && needsInput(kind)) {
              void room.ask(kind + "-state", { enabled: false }).catch(() => undefined);
            }
          }
          if (!capture.current) return;
          const audio = capture.current.getAudioTracks()[0];
          const video = capture.current.getVideoTracks()[0];
          if (audio) {
            audio.enabled = room.audioEnabled;
            setMic(new MediaStream([audio]));
          }
          if (video && !room.producers.has("camera")) {
            video.enabled = room.videoEnabled;
            cameraTrack.current = video;
            setRawVideoTrack(video);
            setCamera(new MediaStream([video]));
            setVideo(video.enabled);
          }
          const publishCamera = async () => {
            if (!room.videoEnabled || room.producers.has("camera") || video?.readyState !== "live") return;
            await room.produce("camera", video);
            // An off event can arrive while WebRTC is creating the producer.
            if (!room.videoEnabled && !room.closed) await room.stopSource("camera");
          };
          const result = await Promise.allSettled([publishCamera(), room.audioEnabled && audio && room.produce("microphone", audio)]);
          if (valid()) {
            for (const [index, entry] of result.entries()) {
              if (entry.status === "rejected") {
                const source = index === 0 ? "Camera" : "Microphone";
                const kind = index === 0 ? "video" : "audio";
                const track = index === 0 ? video : audio;
                if (capture.current?.getTracks().includes(track) && !room.producers.has(index === 0 ? "camera" : "microphone")) {
                  track.enabled = false;
                  void room.ask(kind + "-state", { enabled: false }).catch(() => undefined);
                }
                console.warn(source + " publication failed", entry.reason?.message);
                notify(source + " could not be published.");
              }
            }
          }

        } catch (error) {
          if (!valid()) return;
          if (error.message === "ROOM_CHANGED") return void join();
          // A failed device/transport handshake can leave a half-joined peer on the SFU.
          if (!mediaReady) socket.disconnect();
          if (error.message === "WAITING_ROOM" || error.message === "JOIN_APPROVAL_REQUIRED") return router.replace(`/waiting/${meetingId}`);
          if (error.message === "AUTH_REQUIRED") return router.replace(`/login?callbackUrl=${encodeURIComponent(route)}`);
          notify(mediaReady ? error.message : error.message + " Reload to retry.");
        }
      };
      const reset = (reason) => {
        ++gen;
        return clearRoom(reason);
      };
      const updatePeer = (data) => {
        setParticipants((previous) => previous.map((entry) => entry.peerId === data.peerId ? { ...entry, ...data } : entry));
      };
      let authExpired = false;
      let recoveringAuth = false;
      const recoverAuth = async () => {
        if (recoveringAuth || replaced || disposed) return;
        recoveringAuth = true;
        const previous = latestToken.current;
        try {
          const session = await getSession({ broadcast: false });
          if (disposed || replaced) return;
          if (session?.user?.id === userId && session.backendToken && session.backendToken !== previous) {
            latestToken.current = session.backendToken;
            socket.connect();
          } else {
            socket.dataReconnectAllowed = true;
            notify("Your meeting authentication expired. Sign in again if it does not reconnect.");
          }
        } finally {
          recoveringAuth = false;
        }
      };
      socket.on("connect", () => {
        authExpired = socket.dataReconnectAllowed = false;
        void join();
      });
      socket.on("auth-expired", () => { authExpired = true; });
      socket.on("media-unavailable", () => notify("Meeting media is temporarily unavailable. Reconnecting…"));
      socket.on("disconnect", () => {
        reset("disconnected");
        if (replaced || !socket.active) releaseCapture();
        if (authExpired) void recoverAuth();
        if (!disposed && !replaced && socket.active) notify("Connection lost. Reconnecting…");
      });
      socket.on("session-replaced", () => {
        replaced = true;
        notify("This account joined from another connection.");
      });
      socket.on("connect_error", (error) => {
        if (error.message === "AUTH_REQUIRED") void recoverAuth();
        else notify("Server connection failed.");
      });
      socket.on("room-move-prepare", async ({ roomToken, id }) => {
        const room = current.current;
        if (room?.token !== roomToken) return;
        await room.recording?.onLeaving("moved");
        if (!room.closed) void room.ask("room-move-ready", { id }).catch(() => undefined);
      });
      socket.on("room-move", async ({ roomToken }) => {
        if (current.current && current.current.token !== roomToken) return;
        const finalized = reset("moved");
        const movingGeneration = gen;
        if (finalized) {
          let timer;
          await Promise.race([finalized, new Promise((resolve) => { timer = setTimeout(resolve, 6000); })]);
          clearTimeout(timer);
        }
        if (!disposed && gen === movingGeneration && socket.connected) void join();
      });
      socket.on("new-producer", (data) => {
        // getProducers is requested after the receive transport exists.
        // It covers earlier signals. RoomMedia deduplicates live arrivals.
        if (current.current?.receive) void current.current.subscribe(data);
      });
      socket.on("producer-closed", ({ remoteProducerId, roomToken }) => {
        if (current.current?.token !== roomToken) return;
        current.current.remove(remoteProducerId);
      });
      socket.on("participant-joined", (data) => setParticipants((previous) =>
        previous.some((entry) => entry.peerId === data.peerId)
          ? previous.map((entry) => entry.peerId === data.peerId ? data : entry)
          : [...previous, data]));
      socket.on("participant-left", ({ peerId }) => {
        setParticipants((previous) => previous.filter((entry) => entry.peerId !== peerId));
        current.current?.removePeer(peerId);
      });
      socket.on("participant-state", (data) => {
        if (data.peerId === socket.id) setSelf(data);
        else updatePeer(data);
      });
      socket.on("audio-state", (data) => updatePeer({ peerId: data.peerId, audioEnabled: data.enabled, adminMuted: data.mutedByAdmin }));
      socket.on("video-state", (data) => updatePeer({ peerId: data.peerId, videoEnabled: data.enabled }));
      socket.on("admin-audio-state", ({ roomToken, enabled, mutedByAdmin }) => {
        if (current.current?.token !== roomToken) return;
        current.current.audioEnabled = enabled;
        mediaIntent.current.audio = enabled;
        for (const track of capture.current?.getAudioTracks() || []) track.enabled = enabled;
        setAudio(enabled);
        setSelf((previous) => ({ ...previous, audioEnabled: enabled, adminMuted: mutedByAdmin }));
      });
      socket.on("host-video-state", ({ roomToken, enabled }) => {
        const room = current.current;
        if (room?.token !== roomToken) return;
        room.videoEnabled = enabled;
        mediaIntent.current.video = enabled;
        if (!enabled) releaseCamera(room);
        else {
          for (const track of capture.current?.getVideoTracks() || []) track.enabled = true;
          if (cameraTrack.current) cameraTrack.current.enabled = true;
        }
        setVideo(enabled);
      });
      socket.on("presentation-stopped", ({ roomToken }) => {
        if (current.current?.token === roomToken) void stopScreen(false);
      });
      socket.on("live-state", (data) => {
        const room = current.current;
        if (room?.token !== data.roomToken) return;
        if (!data.features.recording) room.recording?.onRevoked();
        const next = room.mergeSnapshot(data);
        if (next) setLive(next);
        else if (!room.resyncing) {
          room.resyncing = room.ask("live-snapshot").then(({ live: snapshot }) => {
            if (room === current.current) setLive(room.mergeSnapshot(snapshot));
          }).catch((error) => notify(error.message)).finally(() => { room.resyncing = null; });
        }
      });
      socket.on("chat-message", (data) => setChat((previous) => [...previous, data].slice(-200)));
      socket.on("active-speaker", ({ userId }) => setActiveSpeaker(userId));
      socket.on("meeting-reaction", (data) => {
        setReaction(data);
        clearTimeout(reactionTimer);
        reactionTimer = setTimeout(() => setReaction(null), 2800);
      });
      socket.on("admin-removed", ({ reason }) => { notify(reason); router.replace("/"); });
      socket.connect();
    };
    begin().catch((error) => { if (!disposed) notify(error.message); });
    return () => {
      disposed = true;
      admission.abort();
      ++gen;
      clearRoom("left");
      socket?.removeAllListeners();
      socket?.disconnect();
      connection.current = null;
      releaseCapture();
      mediaIntent.current = { audio: null, video: null };
    };
  }, [meetingId, userId, hasToken, authReady, router, notify, stopScreen, releaseCamera, watchDevice]);

  const toggle = async (kind) => {
    const room = current.current;
    const audio = kind === "audio";
    const signal = audio ? "audio-state" : "video-state";
    const enabled = !(audio ? room?.audioEnabled : room?.videoEnabled);
    try {
      if (!room) throw new Error("Wait for the meeting media to connect.");
      // Don't wait for the server round trip to release the physical camera.
      if (!audio && !enabled) releaseCamera(room);
      await room.ask(signal, { enabled });
      if (!enabled || room !== current.current) return;
      const raw = capture.current?.getTracks().find((track) => track.kind === kind && track.readyState === "live");
      if (!raw) {
        const prefs = mediaPreferences(userId);
        await changeInput(kind, prefs[kind], prefs.quality, true);
      } else if (!room.producers.has(audio ? "microphone" : "camera")) {
        raw.enabled = audio ? room.audioEnabled : room.videoEnabled;
        if (raw.enabled) await room.produce(audio ? "microphone" : "camera", raw);
      }
    } catch (error) {
      if (room && room === current.current && enabled) void room.ask(signal, { enabled: false }).catch(() => undefined);
      notify(error.name === "NotAllowedError" ? "Device access was denied. Check your browser permissions." : error.message);
    }
  };
  const action = useCallback((action, data) => ask("live-action", { action, ...data }), [ask]);
  return { media, audioEnabled, videoEnabled, toggleAudio: () => toggle("audio"), toggleVideo: () => toggle("video"), camera, mic, rawVideoTrack, changeInput,
    remote, participants, self, live, chat, reaction, activeSpeaker, ask, action, display, startScreen, stopScreen, replaceCamera };
}

