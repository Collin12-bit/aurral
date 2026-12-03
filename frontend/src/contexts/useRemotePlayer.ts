import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  PlayerCommand,
  PlayerDevice,
  PlayerState,
} from "../../../backend/services/playerDevices.ts";
import type { WebSocketChannelMessage } from "../../../backend/services/websocketService.ts";
import { useWebSocketChannel } from "../hooks/useWebSocket";
import type { createAudioEngine } from "../utils/audioEngine";
import { getRequestToken } from "../utils/api/core";
import {
  getUpcomingTracks,
  isAutoplayEntry,
  type LibraryQueueSpec,
  type QueueEntry,
  type QueueSource,
  type QueueState,
  type QueueTrackInput,
  type RadioSeed,
  type RepeatMode,
} from "../utils/audioQueue";
import {
  PLAYER_DEVICES_CHANNEL,
  REMOTE_UP_NEXT,
  TAP_PROMPT_MS,
  TRANSFER_LIMIT,
  keepTrack,
  queueInputOf,
  REMOTE_REPLY_MS,
  REMOTE_REPORT_MS,
  canSetVolume,
  deviceLabel,
  portableSource,
  remotePosition,
  remoteTrackOf,
  entryNumber,
  sentQueueOf,
  sentTrackOf,
  transferAck,
  type Took,
} from "../utils/remotePlayer";
import { sendWebSocketMessage } from "../utils/webSocketConnection";
import { useToast } from "./ToastContext";

type Engine = ReturnType<typeof createAudioEngine>;
type Pending = "command" | "move" | "handoff" | "stop" | "enqueue";

type PendingEntry = {
  deviceId: string;
  kind: Pending;
  timer: number;
  transfer?: number;
  done?: string;
};
type PendingSlot = { current: PendingEntry | null };

export type RemoteDevice = PlayerDevice & { label: string; receivedAt: number };

type LibraryQueueOptions = {
  label: string;
  shuffle?: boolean;
  first?: QueueTrackInput | null;
  initialTracks?: QueueTrackInput[];
  startTrackId?: string | number | null;
};

export type LocalPlayer = {
  enabled: boolean;
  device: string;
  name: string;
  engine: Engine;
  playback: ReturnType<Engine["getSnapshot"]>;
  currentTrack: QueueEntry | null;
  source: QueueSource | null;
  volume: number;
  muted: boolean;
  togglePlayPause: () => void;
  playNext: () => void;
  playPrevious: () => void;
  seek: (position: number) => void;
  setVolume: (volume: number) => void;
  setMuted: (muted: boolean) => void;
  playTransferred: (
    tracks: QueueTrackInput[],
    options: {
      start: number;
      position?: number;
      shuffle?: boolean;
      repeat?: RepeatMode;
      source?: QueueSource | null;
    },
  ) => boolean;
  startLibraryQueue: (spec: LibraryQueueSpec, options: LibraryQueueOptions) => Promise<boolean>;
  libraryRequest: () => number;
  queue: QueueState;
  autoplayEnabled: boolean;
  setShuffleEnabled: (enabled: boolean) => void;
  toggleRepeat: () => void;
  setAutoplayEnabled: (enabled: boolean) => void;
  skipTo: (playbackIndex: number) => void;
  removeFromQueue: (entryId: string) => void;
  reorderUpcoming: (entryIds: string[]) => void;
  clearUpcoming: () => unknown;
  clearQueue: () => unknown;
  insertTracks: (
    tracks: QueueTrackInput[],
    position: "next" | "end",
    options: { source?: QueueSource | null },
  ) => unknown;
  startRadio: (
    seed: RadioSeed,
    options: { label: string; first?: QueueTrackInput | null },
  ) => Promise<boolean>;
};

const REPEAT_ORDER: RepeatMode[] = ["off", "all", "one"];

const LEVEL_SEND_MS = 100;

const newTransfer = () => Math.floor(Math.random() * 2 ** 31) + 1;

const TIMEOUT_MESSAGES: Record<Pending, (label: string) => string> = {
  command: (label) => `${label} didn't respond.`,
  move: (label) => `${label} didn't start playing.`,
  stop: (label) => `${label} didn't stop.`,
  enqueue: (label) => `${label} didn't confirm the tracks were added.`,
  handoff: (label) => `${label} couldn't hand over what it's playing.`,
};

const NO_DEVICES: RemoteDevice[] = [];

const seconds = (value: number) => (Number.isFinite(value) ? Math.min(Math.max(value, 0), 1e6) : 0);

export function useRemotePlayer(local: LocalPlayer) {
  const { engine, playback, enabled, device } = local;
  const { showError, showInfo, showSuccess, addToast } = useToast();
  const [devices, setDevices] = useState<(PlayerDevice & { receivedAt: number })[]>([]);
  const [targetId, setTargetId] = useState<string | null>(null);
  const [volumeSettable] = useState(canSetVolume);
  const levelSendRef = useRef<{
    timer: number;
    deviceId: string | null;
    command: PlayerCommand | null;
  }>({ timer: 0, deviceId: null, command: null });
  const heldLevelRef = useRef<{
    deviceId?: string;
    volume?: number;
    muted?: boolean;
    until?: number;
  }>({});
  const pendingRef = useRef<PendingEntry | null>(null);
  const commandRef = useRef<PendingEntry | null>(null);
  const tookRef = useRef<Took | null>(null);
  const latestTransferRef = useRef(0);
  const handedOverRef = useRef<{ transfer: number; entries: Set<string> } | null>(null);
  const handedFromRef = useRef<{
    deviceId: string;
    transfer: number;
    until: number;
    first: number;
    last: number;
  } | null>(null);
  const askedToPlayRef = useRef(false);
  const localRef = useRef(local);
  localRef.current = local;

  const views = useMemo(() => {
    const names = [local.name, ...devices.map((entry) => entry.name)];
    return devices.map((entry): RemoteDevice => ({ ...entry, label: deviceLabel(entry, names) }));
  }, [devices, local.name]);
  const viewsRef = useRef(views);
  viewsRef.current = views;
  const target = views.find((entry) => entry.id === targetId) ?? null;

  const labelOf = useCallback(
    (id: string) => viewsRef.current.find((entry) => entry.id === id)?.label ?? "That device",
    [],
  );

  const upcoming = useMemo(() => getUpcomingTracks(local.queue), [local.queue]);
  const upNext = useMemo(
    () =>
      upcoming.slice(0, REMOTE_UP_NEXT).map(({ track }) => ({
        entryId: track.entryId.slice(0, 200),
        autoplay: isAutoplayEntry(track),
        track: remoteTrackOf(track),
      })),
    [upcoming],
  );
  const upNextRef = useRef(upNext);
  upNextRef.current = upNext;
  const sentUpNextRef = useRef<unknown>(null);

  const report = useCallback(() => {
    const { currentTrack, source, volume, muted, queue, autoplayEnabled } = localRef.current;
    const snapshot = engine.getSnapshot();
    const changed = sentUpNextRef.current !== upNextRef.current;
    sentUpNextRef.current = upNextRef.current;
    const { took, ack } = transferAck(
      tookRef.current,
      queue,
      currentTrack?.entryId,
      localRef.current.libraryRequest(),
    );
    tookRef.current = took;
    const state: PlayerState = {
      track: currentTrack ? remoteTrackOf(currentTrack) : null,
      source: portableSource(source, false),
      playing: snapshot.isPlaying,
      position: seconds(engine.getPosition()),
      duration: seconds(snapshot.duration),
      volume: volumeSettable ? volume : null,
      muted,
      blocked: snapshot.isBlocked,
      shuffle: queue.isShuffleEnabled,
      repeat: queue.repeatMode,
      autoplay: autoplayEnabled,
      ...(changed && { upNext: upNextRef.current }),
      ...(ack != null && { took: ack }),
    };
    if (!sendWebSocketMessage({ type: "player_state", state })) sentUpNextRef.current = null;
  }, [engine, volumeSettable]);

  const clear = useCallback((slot: PendingSlot) => {
    if (slot.current) window.clearTimeout(slot.current.timer);
    slot.current = null;
  }, []);

  const settle = useCallback(() => {
    clear(pendingRef);
    clear(commandRef);
  }, [clear]);

  const expire = useCallback(
    (slot: PendingSlot, ms: number) => {
      const pending = slot.current;
      if (!pending) return;
      window.clearTimeout(pending.timer);
      const label = labelOf(pending.deviceId);
      pending.timer = window.setTimeout(() => {
        if (slot.current !== pending) return;
        slot.current = null;
        showError(TIMEOUT_MESSAGES[pending.kind](label));
      }, ms);
    },
    [labelOf, showError],
  );

  const sendCommand = useCallback(
    (deviceId: string, command: PlayerCommand, kind: Pending = "command", done?: string) => {
      if (!sendWebSocketMessage({ type: "player_command", deviceId, command })) {
        showError(`Couldn't reach ${labelOf(deviceId)}.`);
        return false;
      }
      const slot = kind === "command" || kind === "enqueue" ? commandRef : pendingRef;
      clear(slot);
      slot.current = {
        deviceId,
        kind,
        timer: 0,
        done,
        ...("transfer" in command && { transfer: command.transfer }),
      };
      expire(slot, REMOTE_REPLY_MS);
      return true;
    },
    [clear, expire, labelOf, showError],
  );

  const leftBehind = useCallback(
    (left: number | undefined, move: string) => {
      if (!left) return;
      showInfo(
        `${left} upcoming ${left === 1 ? "track" : "tracks"} couldn't ${move}. Only tracks ` +
          `from your Library and playlists can, up to ${TRANSFER_LIMIT} at a time.`,
      );
    },
    [showInfo],
  );

  const playSent = (command: Extract<PlayerCommand, { action: "play_tracks" }>) => {
    const token = getRequestToken();
    return localRef.current.playTransferred(
      command.tracks.map((track) => queueInputOf(track, token)),
      {
        start: Math.min(command.start, command.tracks.length - 1),
        position: command.position,
        shuffle: command.shuffle,
        repeat: command.repeat,
        source:
          command.source && command.library
            ? { ...command.source, libraryQueue: command.library }
            : (command.source ?? null),
      },
    );
  };

  const runCommand = (command: PlayerCommand, from: string | null) => {
    const player = localRef.current;
    const snapshot = engine.getSnapshot();
    const running = snapshot.isPlaying || snapshot.isStarting;
    switch (command.action) {
      case "play":
        askedToPlayRef.current = true;
        if (!running) player.togglePlayPause();
        break;
      case "pause": {
        const handed = handedOverRef.current;
        const stale =
          command.transfer != null &&
          (handed?.transfer !== command.transfer ||
            !handed.entries.has(player.currentTrack?.entryId ?? ""));
        if (running && !stale) player.togglePlayPause();
        break;
      }
      case "next":
        player.playNext();
        break;
      case "previous":
        player.playPrevious();
        break;
      case "seek":
        player.seek(command.position);
        break;
      case "volume":
        player.setVolume(command.volume);
        break;
      case "mute":
        player.setMuted(command.muted);
        break;
      case "stop":
        player.clearQueue();
        break;
      case "hand_over": {
        const sent = sentQueueOf(player.queue);
        if (!from || !sent) return;
        handedOverRef.current = {
          transfer: command.transfer,
          entries: new Set(player.queue.queue.map((entry) => entry.entryId)),
        };
        sendWebSocketMessage({
          type: "player_command",
          deviceId: from,
          command: {
            action: "play_tracks",
            transfer: command.transfer,
            ...sent,
            position: seconds(engine.getPosition()),
            shuffle: player.queue.isShuffleEnabled,
            repeat: player.queue.repeatMode,
            source: portableSource(player.source),
            reply: true,
          },
        });
        return;
      }
      case "play_tracks": {
        latestTransferRef.current = command.transfer;
        const first = player.queue.nextEntryId;
        askedToPlayRef.current = playSent(command);
        tookRef.current = askedToPlayRef.current
          ? { transfer: command.transfer, first, last: first + command.tracks.length - 1 }
          : null;
        return;
      }
      case "play_library": {
        const first = player.queue.nextEntryId;
        const token = getRequestToken();
        const request = player.libraryRequest() + 1;
        latestTransferRef.current = command.transfer;
        askedToPlayRef.current = true;
        void player
          .startLibraryQueue(command.spec, {
            label: command.label,
            shuffle: command.shuffle,
            first: command.first ? queueInputOf(command.first, token) : null,
            initialTracks: command.tracks.map((track) => queueInputOf(track, token)),
            startTrackId: command.startTrackId ?? null,
          })
          .then(
            (started) => started,
            () => false,
          )
          .then((started) => {
            if (latestTransferRef.current !== command.transfer) return;
            const installed = started && player.libraryRequest() === request;
            tookRef.current = installed
              ? {
                  transfer: command.transfer,
                  first,
                  last: null,
                  library: { label: command.label, spec: command.spec, request },
                }
              : null;
            if (!installed) askedToPlayRef.current = false;
          });
        return;
      }
      case "shuffle":
        player.setShuffleEnabled(command.enabled);
        return;
      case "repeat": {
        const steps =
          (REPEAT_ORDER.indexOf(command.mode) -
            REPEAT_ORDER.indexOf(player.queue.repeatMode) +
            REPEAT_ORDER.length) %
          REPEAT_ORDER.length;
        for (let step = 0; step < steps; step += 1) player.toggleRepeat();
        return;
      }
      case "autoplay":
        player.setAutoplayEnabled(command.enabled);
        return;
      case "skip_to": {
        const entry = upcoming.find(({ track }) => track.entryId === command.entryId);
        if (entry) player.skipTo(entry.index);
        return;
      }
      case "remove":
        player.removeFromQueue(command.entryId);
        return;
      case "reorder": {
        const known = new Set(upcoming.map(({ track }) => track.entryId));
        const moved = [...new Set(command.entryIds)].filter((id) => known.has(id));
        const kept = new Set(moved);
        player.reorderUpcoming([
          ...moved,
          ...upcoming.flatMap(({ track }) => (kept.has(track.entryId) ? [] : [track.entryId])),
        ]);
        return;
      }
      case "clear_upcoming":
        player.clearUpcoming();
        return;
      case "enqueue": {
        const token = getRequestToken();
        const added = player.insertTracks(
          command.tracks.map((track) => queueInputOf(track, token)),
          command.position,
          { source: command.source ?? null },
        );
        if (added && from && command.transfer != null) {
          sendWebSocketMessage({
            type: "player_command",
            deviceId: from,
            command: { action: "added", transfer: command.transfer },
          });
        }
        return;
      }
      case "radio":
        askedToPlayRef.current = true;
        void player.startRadio(command.seed, {
          label: command.label,
          first: command.first ? queueInputOf(command.first, getRequestToken()) : null,
        });
        return;
    }
    report();
  };

  const heldLevel = (deviceId: string, state: PlayerState | null) => {
    const held = heldLevelRef.current;
    if (!state || held.deviceId !== deviceId || Date.now() > (held.until ?? 0)) return state;
    return { ...state, volume: held.volume ?? state.volume, muted: held.muted ?? state.muted };
  };

  const emptied = (deviceId: string) => {
    const stopped = pendingRef.current?.kind === "stop" && pendingRef.current.deviceId === deviceId;
    settle();
    setTargetId(null);
    if (stopped)
      addToast({ message: `Stopped ${labelOf(deviceId)} and cleared its queue` }, "success");
    else showInfo(`${labelOf(deviceId)} has nothing queued anymore. Stopped controlling it.`);
  };

  const handleMessage = (message: WebSocketChannelMessage) => {
    if (message.type === "player_command") {
      const { command, from } = message;
      if (command.action === "added") {
        const pending = commandRef.current;
        if (
          pending?.kind === "enqueue" &&
          pending.deviceId === from &&
          pending.transfer === command.transfer
        ) {
          clear(commandRef);
          if (pending.done) showSuccess(pending.done);
        }
        return;
      }
      if (command.action !== "play_tracks" || !command.reply) {
        runCommand(command, from);
        return;
      }
      const pending = pendingRef.current;
      if (
        pending?.kind !== "handoff" ||
        pending.deviceId !== from ||
        pending.transfer !== command.transfer
      ) {
        return;
      }
      clear(pendingRef);
      const first = localRef.current.queue.nextEntryId;
      if (playSent(command)) {
        handedFromRef.current = {
          deviceId: from,
          transfer: command.transfer,
          until: Date.now() + TAP_PROMPT_MS,
          first,
          last: first + command.tracks.length - 1,
        };
        askedToPlayRef.current = true;
        leftBehind(command.left, `come over from ${labelOf(from)}`);
      } else showError(`Couldn't pick up from ${labelOf(pending.deviceId)}.`);
      return;
    }
    if (message.type === "device_list") {
      const receivedAt = Date.now();
      const next = message.devices
        .filter((entry) => entry.id !== device)
        .map((entry) => ({
          ...entry,
          state: keepTrack(devices.find(({ id }) => id === entry.id)?.state, entry.state),
          receivedAt,
        }));
      setDevices(next);
      const online = new Set(next.map((entry) => entry.id));
      const pending = pendingRef.current;
      for (const slot of [pendingRef, commandRef]) {
        const waiting = slot.current;
        if (!waiting || online.has(waiting.deviceId)) continue;
        clear(slot);
        if (slot === pendingRef || waiting.deviceId !== pending?.deviceId) {
          showError(`${labelOf(waiting.deviceId)} isn't online anymore.`);
        }
      }
      const targetState = next.find((entry) => entry.id === targetId)?.state;
      if (targetId && online.has(targetId) && !targetState?.track) emptied(targetId);
      if (targetId && !online.has(targetId)) {
        setTargetId(null);
        if (pending?.deviceId !== targetId) {
          showInfo(`Lost connection to ${labelOf(targetId)}. Stopped controlling it.`);
        }
      }
      return;
    }
    if (message.type !== "player_state" || message.deviceId === device) return;
    const { deviceId, state } = message;
    const receivedAt = Date.now();
    const before = devices.find((entry) => entry.id === deviceId)?.state;
    setDevices((current) =>
      current.map((entry) =>
        entry.id === deviceId
          ? { ...entry, state: heldLevel(deviceId, keepTrack(entry.state, state)), receivedAt }
          : entry,
      ),
    );
    if (targetId === deviceId && !state?.track) {
      emptied(deviceId);
      return;
    }
    const pending = pendingRef.current?.deviceId === deviceId ? pendingRef.current : null;
    const sent = commandRef.current?.deviceId === deviceId ? commandRef.current : null;
    if (state?.blocked && !before?.blocked && (pending || sent || targetId === deviceId)) {
      if (pending?.kind === "move") expire(pendingRef, TAP_PROMPT_MS);
      else if (pending) clear(pendingRef);
      if (sent?.kind === "command") clear(commandRef);
      addToast(
        {
          title: `${labelOf(deviceId)} blocked playback`,
          message: "Its browser needs a tap before it can play. Select Play on that device.",
        },
        "warning",
      );
      return;
    }
    if (sent?.kind === "command") clear(commandRef);
    if (pending?.kind === "move" && state?.playing && state.took === pending.transfer) {
      clear(pendingRef);
      engine.pause();
      setTargetId(deviceId);
    }
  };

  const { isConnected } = useWebSocketChannel(PLAYER_DEVICES_CHANNEL, handleMessage, { enabled });
  const live = enabled && isConnected;
  const running = playback.isPlaying || playback.isStarting;
  const localEntry = local.currentTrack?.entryId ?? null;

  useEffect(() => {
    if (!live) return;
    sentUpNextRef.current = null;
    sendWebSocketMessage({
      type: "device_hello",
      deviceId: device,
      name: local.name,
      active: running,
    });
  }, [device, live, local.name, running]);

  useEffect(() => {
    if (!live) return undefined;
    report();
    if (!playback.isPlaying) return undefined;
    const interval = window.setInterval(report, REMOTE_REPORT_MS);
    return () => window.clearInterval(interval);
  }, [
    report,
    live,
    local.currentTrack,
    local.volume,
    local.muted,
    local.queue.isShuffleEnabled,
    local.queue.repeatMode,
    local.autoplayEnabled,
    upNext,
    playback.isPlaying,
    playback.duration,
    playback.isBlocked,
  ]);

  useEffect(() => {
    if (!live) return undefined;
    return engine.subscribeSeek(report);
  }, [engine, live, report]);

  useEffect(() => {
    if (!playback.isBlocked || !askedToPlayRef.current) return;
    askedToPlayRef.current = false;
    addToast(
      {
        title: "Tap to allow playback",
        message: "Another device asked this one to play, and the browser needs a tap first.",
        action: { label: "Play", onClick: () => localRef.current.togglePlayPause() },
        duration: TAP_PROMPT_MS,
      },
      "warning",
    );
  }, [addToast, playback.isBlocked]);

  useEffect(() => {
    if (playback.isPlaying) askedToPlayRef.current = false;
  }, [playback.isPlaying]);

  useEffect(() => {
    const handed = handedFromRef.current;
    const entry = entryNumber(localEntry);
    const ours = handed != null && entry >= handed.first && entry <= handed.last;
    if (handed && !ours && entry >= handed.first) handedFromRef.current = null;
    const handedFrom = ours && Date.now() < handed.until ? handed.deviceId : null;
    if (playback.isPlaying) {
      handedFromRef.current = null;
      const from = targetId ?? handedFrom;
      const transfer = ours && handed.deviceId === from ? handed.transfer : undefined;
      if (from) {
        sendWebSocketMessage({
          type: "player_command",
          deviceId: from,
          command: { action: "pause", ...(transfer != null && { transfer }) },
        });
      }
      if (targetId) setTargetId(null);
      return;
    }
    if (!targetId) return;
    if (playback.isBlocked && handedFrom === targetId) {
      setTargetId(null);
    } else if (!live) {
      setTargetId(null);
      showInfo("Lost connection to the server. Stopped controlling the other device.");
    }
  }, [live, localEntry, playback.isBlocked, playback.isPlaying, showInfo, targetId]);

  useEffect(() => {
    if (pendingRef.current?.kind === "move") clear(pendingRef);
  }, [clear, localEntry]);

  useEffect(() => settle, [settle]);

  const remote = useMemo(() => {
    if (!target) return null;
    const { id, state, receivedAt } = target;
    const send = (command: PlayerCommand) => sendCommand(id, command);
    const tell = (command: PlayerCommand) => {
      if (!sendWebSocketMessage({ type: "player_command", deviceId: id, command })) {
        showError(`Couldn't reach ${target.label}.`);
      }
    };
    const upNext = state?.upNext ?? [];
    const onlyLibrary = () =>
      showError(`Only tracks from your Library and playlists can play on ${target.label}.`);
    const sentTracks = (tracks: QueueTrackInput | QueueTrackInput[]) =>
      (Array.isArray(tracks) ? tracks : [tracks]).flatMap((track) => sentTrackOf(track) ?? []);
    const nudge = (change: Partial<PlayerState>) =>
      setDevices((current) =>
        current.map((entry) =>
          entry.id === id && entry.state
            ? {
                ...entry,
                state: { ...entry.state, ...change },
                receivedAt: "position" in change ? Date.now() : entry.receivedAt,
              }
            : entry,
        ),
      );
    const setLevel = (change: { volume?: number; muted?: boolean }, command: PlayerCommand) => {
      const held = heldLevelRef.current.deviceId === id ? heldLevelRef.current : {};
      heldLevelRef.current = {
        ...held,
        ...change,
        deviceId: id,
        until: Date.now() + REMOTE_REPLY_MS,
      };
      nudge(change);
      const throttle = levelSendRef.current;
      if (throttle.deviceId !== id) {
        window.clearTimeout(throttle.timer);
        Object.assign(throttle, { timer: 0, deviceId: id, command: null });
      }
      throttle.command = command;
      if (throttle.timer) return;
      send(command);
      throttle.command = null;
      throttle.timer = window.setTimeout(function flush() {
        const next = throttle.command;
        throttle.command = null;
        throttle.timer = next ? window.setTimeout(flush, LEVEL_SEND_MS) : 0;
        if (next) sendCommand(id, next);
      }, LEVEL_SEND_MS);
    };
    return {
      device: target,
      getPosition: () => (state ? remotePosition(state, receivedAt, Date.now()) : 0),
      togglePlayPause: () => send({ action: state?.playing ? "pause" : "play" }),
      playNext: () => send({ action: "next" }),
      playPrevious: () => send({ action: "previous" }),
      seek: (position: number) => {
        if (!Number.isFinite(position)) return;
        const next = seconds(state?.duration ? Math.min(position, state.duration) : position);
        nudge({ position: next });
        send({ action: "seek", position: next });
      },
      setVolume: (volume: number) => {
        const level = Math.min(Math.max(Number(volume) || 0, 0), 1);
        setLevel({ volume: level }, { action: "volume", volume: level });
      },
      setMuted: (muted: boolean) => setLevel({ muted }, { action: "mute", muted }),
      setShuffleEnabled: (enabled: boolean) => {
        nudge({ shuffle: enabled });
        tell({ action: "shuffle", enabled });
      },
      toggleRepeat: () => {
        const current = REPEAT_ORDER.indexOf(state?.repeat ?? "off");
        const mode = REPEAT_ORDER[(current + 1) % REPEAT_ORDER.length] ?? "off";
        nudge({ repeat: mode });
        tell({ action: "repeat", mode });
      },
      setAutoplayEnabled: (enabled: boolean) => {
        nudge({ autoplay: enabled });
        tell({ action: "autoplay", enabled });
      },
      skipTo: (index: number) => {
        const entry = upNext[index];
        if (entry) send({ action: "skip_to", entryId: entry.entryId });
      },
      removeFromQueue: (entryId: string) => {
        nudge({ upNext: upNext.filter((entry) => entry.entryId !== entryId) });
        tell({ action: "remove", entryId });
      },
      reorderUpcoming: (entryIds: string[]) => {
        const byId = new Map(upNext.map((entry) => [entry.entryId, entry]));
        const ordered = entryIds.flatMap((entryId) => byId.get(entryId) ?? []);
        nudge({ upNext: ordered });
        tell({ action: "reorder", entryIds: ordered.map((entry) => entry.entryId) });
      },
      stop: () => {
        sendCommand(id, { action: "stop" }, "stop");
      },
      clearUpcoming: () => {
        nudge({ upNext: upNext.filter((entry) => entry.autoplay) });
        tell({ action: "clear_upcoming" });
      },
      insertTracks: (
        tracks: QueueTrackInput | QueueTrackInput[],
        position: "next" | "end",
        source: QueueSource | null | undefined,
      ) => {
        const all = Array.isArray(tracks) ? tracks : [tracks];
        const supported = sentTracks(all);
        if (supported.length === 0) {
          onlyLibrary();
          return false as const;
        }
        const sent = supported.slice(0, TRANSFER_LIMIT);
        const delivered = sendCommand(
          id,
          {
            action: "enqueue",
            position,
            tracks: sent,
            source: portableSource(source),
            transfer: newTransfer(),
          },
          "enqueue",
          `${position === "next" ? "Playing next" : "Added to queue"} on ${target.label}`,
        );
        if (!delivered) return false as const;
        const skipped = all.length - sent.length;
        if (skipped > 0) {
          const outside = all.length - supported.length;
          showError(
            `${skipped} of ${all.length} tracks weren't added on ${target.label}: ` +
              [
                outside > 0 && `${outside} aren't in your Library or playlists`,
                supported.length > sent.length &&
                  `${supported.length - sent.length} go past the ${TRANSFER_LIMIT}-track limit`,
              ]
                .filter(Boolean)
                .join(", and ") +
              ".",
          );
        }
        return "sent" as const;
      },
      startRadio: (
        seed: RadioSeed,
        { label, first }: { label: string; first?: QueueTrackInput | null },
      ) => {
        const firstSent = first ? sentTrackOf(first) : null;
        tell({ action: "radio", seed, label: label.slice(0, 500), first: firstSent });
        return Promise.resolve(true);
      },
      play: (queue: QueueState, playHere: () => void) => {
        const sent = sentQueueOf(queue);
        if (sent) {
          const { left, ...move } = sent;
          sendCommand(
            id,
            {
              action: "play_tracks",
              transfer: newTransfer(),
              ...move,
              shuffle: queue.isShuffleEnabled,
              source: portableSource(queue.source),
            },
            "move",
          );
          leftBehind(left, `go to ${target.label}`);
          return;
        }
        addToast(
          {
            message: `Only tracks from your Library and playlists can play on ${target.label}.`,
            action: { label: "Play here", onClick: playHere },
            duration: 8000,
          },
          "error",
        );
      },
      playLibrary: (
        spec: LibraryQueueSpec,
        {
          label,
          shuffle = false,
          first = null,
          initialTracks = [],
          startTrackId = null,
        }: LibraryQueueOptions,
      ) => {
        const firstSent = first ? sentTrackOf(first) : null;
        const tracks = first ? [] : sentTracks(initialTracks);
        if (first ? !firstSent : initialTracks.length > 0 && tracks.length === 0) {
          onlyLibrary();
          return Promise.resolve(true);
        }
        sendCommand(
          id,
          {
            action: "play_library",
            transfer: newTransfer(),
            spec,
            label: label.slice(0, 500) || "Library",
            shuffle,
            first: firstSent,
            tracks: tracks.slice(0, TRANSFER_LIMIT),
            startTrackId,
          },
          "move",
        );
        leftBehind(
          first ? 0 : initialTracks.length - Math.min(tracks.length, TRANSFER_LIMIT),
          `go to ${target.label}`,
        );
        return Promise.resolve(true);
      },
    };
  }, [addToast, leftBehind, sendCommand, showError, target]);

  const control = useCallback(
    (id: string) => {
      settle();
      handedFromRef.current = null;
      engine.pause();
      setTargetId(id);
    },
    [engine, settle],
  );

  const stopControlling = useCallback(() => {
    settle();
    setTargetId(null);
  }, [settle]);

  const playHere = useCallback(() => {
    if (targetId)
      sendCommand(targetId, { action: "hand_over", transfer: newTransfer() }, "handoff");
  }, [sendCommand, targetId]);

  const playThere = useCallback(
    (id: string) => {
      const player = localRef.current;
      const sent = sentQueueOf(player.queue);
      if (!sent) {
        showError("Only tracks from your Library and playlists can move to another device.");
        return;
      }
      const { left, ...move } = sent;
      sendCommand(
        id,
        {
          action: "play_tracks",
          transfer: newTransfer(),
          ...move,
          position: seconds(engine.getPosition()),
          shuffle: player.queue.isShuffleEnabled,
          repeat: player.queue.repeatMode,
          source: portableSource(player.source),
        },
        "move",
      );
      leftBehind(left, `go to ${labelOf(id)}`);
    },
    [engine, labelOf, leftBehind, sendCommand, showError],
  );

  return {
    devices: live ? views : NO_DEVICES,
    remote,
    control,
    stopControlling,
    playHere,
    playThere,
  };
}
