import type {
  PlayerDevice,
  PlayerSentTrack,
  PlayerState,
} from "../../../backend/services/playerDevices.ts";
import { apiPathOf, resolveApiPath } from "./api/core.ts";
import {
  AUTOPLAY_SOURCE,
  isAutoplayEntry,
  normalizeQueueTrack,
  type LibraryQueueSpec,
  type QueueEntry,
  type QueueSource,
  type QueueState,
  type QueueTrackInput,
} from "./audioQueue.ts";
import { withToken, withoutToken } from "./queueStorage.ts";

type RemoteTrack = NonNullable<PlayerState["track"]>;

export const PLAYER_DEVICES_CHANNEL = "player-devices";
export const REMOTE_REPLY_MS = 3000;
export const REMOTE_REPORT_MS = 5000;
export const REMOTE_UP_NEXT = 50;
export const TAP_PROMPT_MS = 60000;
export const TRANSFER_LIMIT = 1000;
const TRANSFER_HISTORY = 20;

export const IDLE_PLAYER_STATE = {
  track: null,
  source: null,
  playing: false,
  position: 0,
  duration: 0,
  volume: null,
  muted: false,
  blocked: false,
  shuffle: false,
  repeat: "off",
  autoplay: false,
} satisfies Required<Omit<PlayerState, "upNext" | "took">>;

export function canSetVolume() {
  try {
    const probe = new Audio();
    probe.volume = 0.5;
    return probe.volume === 0.5;
  } catch {
    return false;
  }
}

function portableUrl(url: string) {
  const stripped = withoutToken(url);
  const plain = stripped ?? url;
  const at = plain.indexOf("?");
  const apiPath = apiPathOf(at < 0 ? plain : plain.slice(0, at));
  return {
    url: apiPath == null ? plain : `/api${apiPath}${at < 0 ? "" : plain.slice(at)}`,
    auth: stripped != null,
  };
}

export function remoteTrackOf(track: Omit<QueueEntry, "entryId">): RemoteTrack {
  const artwork = track.artwork ? portableUrl(track.artwork) : null;
  return {
    id: track.id,
    title: track.title?.slice(0, 500),
    artist: track.artist?.slice(0, 500),
    album: track.album?.slice(0, 500),
    artwork: artwork?.url ?? null,
    durationMs: track.durationMs,
    isPreview: track.isPreview,
    libraryTrackId: track.libraryTrackId,
    libraryAlbumId: track.libraryAlbumId,
    libraryArtistId: track.libraryArtistId,
    artistMbid: track.artistMbid,
    albumMbid: track.albumMbid,
    trackMbid: track.trackMbid,
    favoriteId: track.favoriteId,
    ...(artwork?.auth && { authFields: ["artwork"] }),
  };
}

export function queueEntryOf(
  { authFields, ...track }: RemoteTrack,
  token: string | null | undefined,
): QueueEntry {
  const path = track.artwork ?? null;
  const local = path?.startsWith("/api/") === true && !path.startsWith("/api//");
  const artwork = path && local ? resolveApiPath(path) : path;
  return {
    ...normalizeQueueTrack({
      ...track,
      artwork:
        artwork && local && authFields?.includes("artwork") ? withToken(artwork, token) : artwork,
    }),
    entryId: `remote:${track.id ?? ""}`,
  };
}

export function upNextEntryOf(
  { entryId, autoplay, track }: NonNullable<PlayerState["upNext"]>[number],
  token: string | null | undefined,
): QueueEntry {
  return {
    ...queueEntryOf(track, token),
    entryId,
    ...(autoplay && { queueSource: AUTOPLAY_SOURCE }),
  };
}

export function sentTrackOf(input: QueueTrackInput): PlayerSentTrack | null {
  const track = normalizeQueueTrack(input);
  const streamPath = track.src && !track.isPreview ? apiPathOf(track.src) : null;
  if (!streamPath?.startsWith("/") || streamPath.startsWith("//")) return null;
  return { streamPath, track: remoteTrackOf(track) };
}

export function queueInputOf(
  { streamPath, track }: PlayerSentTrack,
  token: string | null | undefined,
): QueueTrackInput {
  const { entryId: _entryId, ...entry } = queueEntryOf(track, token);
  return { ...entry, src: withToken(resolveApiPath(streamPath), token), recordHistory: true };
}

export type Took = {
  transfer: number;
  first: number;
  last: number | null;
  library?: { label: string; spec: LibraryQueueSpec; request: number };
};

const LIBRARY_FILTER = [
  "source",
  "query",
  "genre",
  "status",
  "artistId",
  "favorite",
  "sort",
] as const satisfies (keyof LibraryQueueSpec)[];

function sameLibrary(source: QueueSource | null, library: Took["library"]) {
  const installed = source?.type === "native-library" ? source.libraryQueue : null;
  if (!installed || !library || source?.label !== library.label) return false;
  return LIBRARY_FILTER.every((key) => String(installed[key]) === String(library.spec[key]));
}

export const entryNumber = (entryId: string | null | undefined) =>
  Number(/^q(\d+)$/.exec(entryId ?? "")?.[1] ?? Number.NaN);

export function transferAck(
  took: Took | null,
  queue: QueueState,
  entryId: string | undefined,
  libraryRequest: number,
) {
  const entry = entryNumber(entryId);
  if (!took || !(entry >= took.first)) return { took, ack: undefined };
  const installed =
    took.library?.request === libraryRequest && sameLibrary(queue.source, took.library);
  const last = took.last ?? (installed ? queue.nextEntryId - 1 : -1);
  return entry <= last
    ? { took: { ...took, last }, ack: took.transfer }
    : { took: null, ack: undefined };
}

export type HandedFrom = {
  deviceId: string;
  transfer: number;
  until: number;
  first: number;
  last: number;
};

export function handedOrigin(handed: HandedFrom | null, entryId: string | null, now: number) {
  if (!handed) return { stale: false, live: null, owner: null, transfer: undefined };
  const entry = entryNumber(entryId);
  const ours = entry >= handed.first && entry <= handed.last;
  return {
    stale: !ours && entry >= handed.first,
    live: ours && now < handed.until ? handed.deviceId : null,
    owner: ours ? handed.deviceId : null,
    transfer: handed.transfer,
  };
}

export function sentQueueOf(state: QueueState) {
  const current = state.currentIndex;
  const tracks: PlayerSentTrack[] = [];
  let start = -1;
  let left = 0;
  state.playbackOrder.forEach((queueIndex, index) => {
    if (index < current - TRANSFER_HISTORY) return;
    const entry = state.queue[queueIndex];
    if (!entry || (index !== current && isAutoplayEntry(entry))) return;
    const sent = sentTrackOf(entry);
    if (index === current) start = sent ? tracks.length : -1;
    if (sent && tracks.length < TRANSFER_LIMIT) tracks.push(sent);
    else if (index > current) left += 1;
  });
  const library = state.source?.libraryQueue;
  return start < 0 ? null : { tracks, start, left, ...(library && { library }) };
}

export function keepTrack(previous: PlayerState | null | undefined, next: PlayerState | null) {
  if (!next) return next;
  const upNext = next.upNext ?? previous?.upNext;
  const merged = upNext ? { ...next, upNext } : next;
  if (!merged.track || !previous?.track) return merged;
  return JSON.stringify(previous.track) === JSON.stringify(merged.track)
    ? { ...merged, track: previous.track }
    : merged;
}

export function portableSource(source: QueueSource | null | undefined, withSeed = true) {
  if (!source) return null;
  const { type, id, label, href, seed } = source;
  return {
    type: type.slice(0, 40),
    id: typeof id === "string" ? id.slice(0, 2000) : id,
    ...(label != null && { label: label.slice(0, 500) }),
    ...(href != null && { href: href.slice(0, 2000) }),
    ...(withSeed && seed && { seed }),
  };
}

export function sourceMatches(
  candidate: Partial<QueueSource> | null | undefined,
  active: Pick<QueueSource, "type" | "id"> | null,
) {
  if (!candidate || !active) return false;
  if (candidate.type && candidate.type !== active.type) return false;
  if (candidate.id != null && String(candidate.id) !== String(active.id)) return false;
  return true;
}

export const remotePosition = (state: PlayerState, receivedAt: number, now: number) => {
  const elapsed = state.playing ? Math.max(0, now - receivedAt) / 1000 : 0;
  const position = state.position + elapsed;
  return state.duration > 0 ? Math.min(position, state.duration) : position;
};

const BROWSERS: [RegExp, string][] = [
  [/Edg(A|iOS)?\//, "Edge"],
  [/OPR\//, "Opera"],
  [/SamsungBrowser\//, "Samsung Internet"],
  [/Firefox\/|FxiOS\//, "Firefox"],
  [/Chrome\/|CriOS\//, "Chrome"],
  [/Safari\//, "Safari"],
];

const SYSTEMS: [RegExp, string][] = [
  [/iPad/, "iPad"],
  [/iPhone|iPod/, "iPhone"],
  [/Android/, "Android"],
  [/CrOS/, "ChromeOS"],
  [/Macintosh|Mac OS X/, "Mac"],
  [/Windows/, "Windows"],
  [/Linux/, "Linux"],
];

const match = (list: [RegExp, string][], ua: string) =>
  list.find(([pattern]) => pattern.test(ua))?.[1] ?? null;

export function browserDeviceName({
  userAgent,
  touch = false,
  installed = false,
}: {
  userAgent: string;
  touch?: boolean;
  installed?: boolean;
}) {
  const reported = match(SYSTEMS, userAgent);
  const system = reported === "Mac" && touch ? "iPad" : reported;
  const browser = installed ? "Aurral" : match(BROWSERS, userAgent);
  if (!system) return browser ? `${browser} web` : "Aurral web";
  return `${browser ?? "Aurral"} on ${system}`;
}

export function thisDeviceName() {
  try {
    return browserDeviceName({
      userAgent: navigator.userAgent,
      touch: navigator.maxTouchPoints > 1,
      installed: window.matchMedia("(display-mode: standalone)").matches,
    });
  } catch {
    return "Aurral web";
  }
}

const shortDeviceId = (id: string) => id.replace(/[^0-9a-z]/gi, "").slice(-4);

export function deviceLabel(device: Pick<PlayerDevice, "id" | "name">, names: string[]) {
  const shared = names.filter((name) => name === device.name).length > 1;
  return shared ? `${device.name} · ${shortDeviceId(device.id)}` : device.name;
}
