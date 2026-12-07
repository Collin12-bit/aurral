import * as v from "valibot";
import { LIBRARY_STATUSES } from "../../lib/libraryStatus.ts";

export const PLAYER_DEVICES_CHANNEL = "player-devices";

const text = (max: number) => v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));
const optionalText = (max: number) => v.optional(v.nullable(v.pipe(v.string(), v.maxLength(max))));
const optionalId = v.optional(
  v.nullable(v.union([v.pipe(v.string(), v.maxLength(200)), v.pipe(v.number(), v.finite())])),
);
const seconds = v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1_000_000));
const level = v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1));

const trackSchema = v.object({
  id: optionalId,
  title: optionalText(500),
  artist: optionalText(500),
  album: optionalText(500),
  artwork: optionalText(2000),
  durationMs: v.optional(v.nullable(v.pipe(v.number(), v.finite(), v.minValue(0)))),
  isPreview: v.optional(v.boolean()),
  libraryTrackId: optionalId,
  libraryAlbumId: optionalId,
  libraryArtistId: optionalId,
  artistMbid: optionalText(200),
  albumMbid: optionalText(200),
  trackMbid: optionalText(200),
  favoriteId: optionalText(200),
  authFields: v.optional(v.pipe(v.array(text(40)), v.maxLength(10))),
});

const entryId = text(200);
const repeatMode = v.picklist(["off", "all", "one"]);
const upNextSchema = v.pipe(
  v.array(v.object({ entryId, autoplay: v.boolean(), track: trackSchema })),
  v.maxLength(50),
);
const sentTrackSchema = v.object({
  streamPath: v.pipe(v.string(), v.maxLength(500), v.regex(/^\/(?!\/)[^?#\s\\]*$/)),
  track: trackSchema,
});
const sentTracks = (min: number) =>
  v.pipe(v.array(sentTrackSchema), v.minLength(min), v.maxLength(1000));
const transfer = v.pipe(v.number(), v.integer(), v.minValue(1));
const optionalString = (max: number) => v.optional(v.pipe(v.string(), v.maxLength(max)));
const libraryQueueSchema = v.object({
  source: optionalString(200),
  query: optionalString(2000),
  genre: optionalString(500),
  status: v.optional(v.picklist(LIBRARY_STATUSES)),
  artistId: v.optional(
    v.union([v.pipe(v.string(), v.maxLength(200)), v.pipe(v.number(), v.finite())]),
  ),
  favorite: v.optional(v.boolean()),
  sort: optionalString(100),
  direction: optionalString(10),
  nextOffset: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  hasMore: v.optional(v.boolean()),
  partial: v.optional(v.boolean()),
});
const radioSeedSchema = v.object({
  trackIds: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(200))), v.maxLength(500))),
  albumIds: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(200))), v.maxLength(500))),
  artists: v.optional(
    v.pipe(
      v.array(
        v.object({
          id: v.nullish(v.pipe(v.string(), v.maxLength(200))),
          mbid: v.nullish(v.pipe(v.string(), v.maxLength(200))),
          name: v.nullish(v.pipe(v.string(), v.maxLength(500))),
        }),
      ),
      v.maxLength(50),
    ),
  ),
});

const sourceSchema = v.object({
  type: text(40),
  id: v.union([v.pipe(v.string(), v.maxLength(2000)), v.pipe(v.number(), v.finite())]),
  label: v.optional(v.pipe(v.string(), v.maxLength(500))),
  href: v.optional(v.pipe(v.string(), v.maxLength(2000))),
  seed: v.optional(radioSeedSchema),
});

const playerStateSchema = v.object({
  track: v.nullable(trackSchema),
  source: v.optional(v.nullable(sourceSchema)),
  playing: v.boolean(),
  position: seconds,
  duration: seconds,
  volume: v.nullable(level),
  muted: v.boolean(),
  blocked: v.boolean(),
  shuffle: v.optional(v.boolean()),
  repeat: v.optional(repeatMode),
  autoplay: v.optional(v.boolean()),
  upNext: v.optional(upNextSchema),
  took: v.optional(transfer),
});

const playerCommandSchema = v.variant("action", [
  v.object({
    action: v.picklist(["play", "next", "previous", "stop"]),
  }),
  v.object({ action: v.literal("pause"), transfer: v.optional(transfer) }),
  v.object({
    action: v.literal("play_tracks"),
    transfer,
    tracks: sentTracks(1),
    start: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(999)),
    position: v.optional(seconds),
    shuffle: v.optional(v.boolean()),
    repeat: v.optional(repeatMode),
    source: v.optional(v.nullable(sourceSchema)),
    library: v.optional(libraryQueueSchema),
    reply: v.optional(v.boolean()),
    left: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  }),
  v.object({
    action: v.literal("play_library"),
    transfer,
    spec: libraryQueueSchema,
    label: text(500),
    shuffle: v.boolean(),
    first: v.optional(v.nullable(sentTrackSchema)),
    tracks: sentTracks(0),
    startTrackId: optionalId,
  }),
  v.object({ action: v.literal("hand_over"), transfer }),
  v.object({ action: v.literal("seek"), position: seconds }),
  v.object({ action: v.literal("volume"), volume: level }),
  v.object({ action: v.literal("mute"), muted: v.boolean() }),
  v.object({ action: v.literal("shuffle"), enabled: v.boolean() }),
  v.object({ action: v.literal("repeat"), mode: repeatMode }),
  v.object({ action: v.literal("autoplay"), enabled: v.boolean() }),
  v.object({ action: v.picklist(["skip_to", "remove"]), entryId }),
  v.object({
    action: v.literal("reorder"),
    entryIds: v.pipe(v.array(entryId), v.maxLength(50)),
  }),
  v.object({ action: v.literal("clear_upcoming") }),
  v.object({
    action: v.literal("enqueue"),
    position: v.picklist(["next", "end"]),
    tracks: sentTracks(1),
    source: v.optional(v.nullable(sourceSchema)),
    transfer: v.optional(transfer),
  }),
  v.object({ action: v.literal("added"), transfer }),
  v.object({
    action: v.literal("radio"),
    seed: radioSeedSchema,
    label: text(500),
    first: v.optional(v.nullable(sentTrackSchema)),
  }),
]);

const playerMessageSchema = v.variant("type", [
  v.object({
    type: v.literal("device_hello"),
    deviceId: text(128),
    name: text(80),
    active: v.optional(v.boolean()),
  }),
  v.object({ type: v.literal("player_state"), state: v.nullable(playerStateSchema) }),
  v.object({
    type: v.literal("player_command"),
    deviceId: text(128),
    command: playerCommandSchema,
  }),
]);

export type PlayerState = v.InferOutput<typeof playerStateSchema>;
export type PlayerCommand = v.InferOutput<typeof playerCommandSchema>;
export type PlayerSentTrack = v.InferOutput<typeof sentTrackSchema>;
export type PlayerClientMessage = v.InferInput<typeof playerMessageSchema>;
export type PlayerDevice = { id: string; name: string; state: PlayerState | null };

export type PlayerDevicesPayload =
  | { type: "device_list"; devices: PlayerDevice[] }
  | { type: "player_state"; deviceId: string; state: PlayerState | null }
  | { type: "player_command"; from: string | null; command: PlayerCommand };

export const PLAYER_MESSAGE_TYPES = new Set(["device_hello", "player_state", "player_command"]);

export type PlayerSocket = {
  user: { id: number } | null;
  subscriptions: Set<string>;
  device?: { id: string; name: string; rank: number };
  playerState?: PlayerState | null;
};

let lastRank = 0;

export function createPlayerDevices<Socket extends PlayerSocket>({
  sockets,
  send,
}: {
  sockets: () => Iterable<Socket>;
  send: (socket: Socket, payload: PlayerDevicesPayload) => void;
}) {
  const userSockets = (userId: number) =>
    [...sockets()].filter((socket) => Number(socket.user?.id) === userId);

  const holder = (userId: number, deviceId: string) => {
    let best: Socket | null = null;
    for (const socket of userSockets(userId)) {
      if (socket.device?.id !== deviceId) continue;
      if (!best || socket.device.rank > (best.device?.rank ?? 0)) best = socket;
    }
    return best;
  };

  const listFor = (userId: number): PlayerDevice[] => {
    const ids = new Set(userSockets(userId).flatMap((socket) => socket.device?.id ?? []));
    return [...ids].flatMap((id) => {
      const socket = holder(userId, id);
      return socket?.device
        ? [{ id, name: socket.device.name, state: socket.playerState ?? null }]
        : [];
    });
  };

  const listening = (socket: Socket) =>
    socket.subscriptions.has(PLAYER_DEVICES_CHANNEL) || socket.subscriptions.has("*");

  const sendList = (userId: number, only?: Socket) => {
    const payload = { type: "device_list" as const, devices: listFor(userId) };
    for (const socket of only ? [only] : userSockets(userId)) {
      if (listening(socket)) send(socket, payload);
    }
  };

  type Message = v.InferOutput<typeof playerMessageSchema>;

  const hello = (
    socket: Socket,
    userId: number,
    message: Extract<Message, { type: "device_hello" }>,
  ) => {
    socket.device = {
      id: message.deviceId,
      name: message.name,
      rank: message.active ? ++lastRank : (socket.device?.rank ?? 0),
    };
    sendList(userId);
  };

  const report = (
    socket: Socket,
    userId: number,
    { state }: Extract<Message, { type: "player_state" }>,
  ) => {
    const upNext = state?.upNext ?? socket.playerState?.upNext;
    socket.playerState = state && upNext ? { ...state, upNext } : state;
    const deviceId = socket.device?.id;
    if (!deviceId || holder(userId, deviceId) !== socket) return;
    for (const other of userSockets(userId)) {
      if (other !== socket && listening(other))
        send(other, { type: "player_state", deviceId, state });
    }
  };

  const relay = (
    socket: Socket,
    userId: number,
    message: Extract<Message, { type: "player_command" }>,
  ) => {
    const target = holder(userId, message.deviceId);
    if (!target) {
      sendList(userId, socket);
      return;
    }
    send(target, {
      type: "player_command",
      from: socket.device?.id ?? null,
      command: message.command,
    });
  };

  return {
    handle(socket: Socket, raw: unknown) {
      const userId = Number(socket.user?.id);
      if (!socket.user || !Number.isFinite(userId)) return false;
      const parsed = v.safeParse(playerMessageSchema, raw);
      if (!parsed.success) return false;
      const message = parsed.output;
      if (message.type === "device_hello") hello(socket, userId, message);
      else if (message.type === "player_state") report(socket, userId, message);
      else relay(socket, userId, message);
      return true;
    },
    subscribed(socket: Socket) {
      const userId = Number(socket.user?.id);
      if (socket.user && Number.isFinite(userId)) sendList(userId, socket);
    },
    left(socket: Socket, userId: number | undefined) {
      if (!socket.device || userId == null) return;
      delete socket.device;
      delete socket.playerState;
      sendList(Number(userId));
    },
  };
}
