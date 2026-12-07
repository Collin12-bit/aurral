import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  AUTOPLAY_SOURCE,
  initialQueueState,
  normalizeQueueTrack,
  queueReducer,
} from "../../frontend/src/utils/audioQueue.ts";
import { resolveApiPath } from "../../frontend/src/utils/api/core.ts";
import {
  browserDeviceName,
  deviceLabel,
  handedOrigin,
  portableSource,
  queueEntryOf,
  queueInputOf,
  sentQueueOf,
  sentTrackOf,
  transferAck,
  remotePosition,
  remoteTrackOf,
} from "../../frontend/src/utils/remotePlayer.ts";

test("a reported track carries no session token, and the controller adds its own", () => {
  const playing = {
    ...normalizeQueueTrack({
      id: "t1",
      title: "Song",
      artist: "Artist",
      src: resolveApiPath("/api/library/stream/t1?token=secret"),
      artwork: resolveApiPath("/api/library/artwork/track/t1?size=300&token=secret"),
      libraryTrackId: 7,
    }),
    entryId: "1",
  };
  const reported = remoteTrackOf(playing);
  assert.doesNotMatch(JSON.stringify(reported), /secret/);
  assert.equal(reported.artwork, "/api/library/artwork/track/t1?size=300");

  const shown = queueEntryOf(reported, "mine");
  assert.equal(shown.artwork, resolveApiPath("/api/library/artwork/track/t1?size=300&token=mine"));
  assert.equal(shown.libraryTrackId, 7);
  assert.equal(shown.title, "Song");

  const radio = {
    type: "radio",
    id: "r1",
    label: "Artist radio",
    seed: { trackIds: ["1"], artists: [] },
  };
  assert.deepEqual(portableSource(radio), radio);
  assert.deepEqual(portableSource(radio, false), {
    type: "radio",
    id: "r1",
    label: "Artist radio",
  });

  const sent = sentTrackOf(playing);
  assert.equal(sent?.streamPath, "/library/stream/t1");
  assert.doesNotMatch(JSON.stringify(sent), /secret/);
  assert.equal(queueInputOf(sent, "mine").src, resolveApiPath("/library/stream/t1?token=mine"));
  assert.equal(sentTrackOf({ ...playing, src: "https://cdn.example/preview.mp3" }), null);

  const plain = remoteTrackOf({ ...playing, artwork: "https://images.example/cover.jpg" });
  assert.equal(queueEntryOf(plain, "mine").artwork, "https://images.example/cover.jpg");
  for (const artwork of ["https://images.example/cover.jpg", "//images.example/c.jpg", "/api//x"]) {
    const forged = { ...reported, artwork, authFields: ["artwork"] };
    assert.doesNotMatch(String(queueEntryOf(forged, "mine").artwork), /mine/);
  }
});

test("a moved queue keeps recent history, skips what can't move, and stops at 1,000 tracks", () => {
  const track = (index: number) =>
    normalizeQueueTrack({
      id: `t${index}`,
      title: `Song ${index}`,
      src: index === 50 ? "https://elsewhere.example/a.mp3" : `/api/library/stream/t${index}`,
    });
  const playing = queueReducer(initialQueueState, {
    type: "PLAY_QUEUE",
    tracks: Array.from({ length: 1200 }, (_, index) => track(index)),
    startTrackId: "t30",
  });
  const withAutoplay = queueReducer(playing, {
    type: "EXTEND_QUEUE",
    tracks: [{ ...track(5000), queueSource: AUTOPLAY_SOURCE }],
  });
  const sent = sentQueueOf(withAutoplay);
  assert.ok(sent);
  assert.equal(sent.tracks[0]?.track.title, "Song 10");
  assert.equal(sent.tracks[sent.start]?.track.title, "Song 30");
  assert.equal(sent.tracks.length, 1000);
  assert.equal(sent.tracks.at(-1)?.track.title, "Song 1010");
  assert.ok(!sent.tracks.some(({ track }) => track.title === "Song 50"));
  assert.equal(sent.left, 1 + 189);

  const outside = queueReducer(initialQueueState, {
    type: "PLAY_QUEUE",
    tracks: [track(50), track(1)],
  });
  assert.equal(sentQueueOf(outside), null);
});

test("a receiver acknowledges a transfer only while it plays the queue that transfer installed", () => {
  const song = (id: string) => normalizeQueueTrack({ id, src: `/api/library/stream/${id}` });
  const before = queueReducer(initialQueueState, { type: "PLAY_QUEUE", tracks: [song("old")] });
  const sent = { transfer: 9, first: before.nextEntryId, last: before.nextEntryId + 1 };
  const moved = queueReducer(queueReducer(before, { type: "CLEAR_QUEUE" }), {
    type: "RESTORE_QUEUE",
    queue: [song("a"), song("b")],
    playbackOrder: [0, 1],
    currentIndex: 1,
  });
  const playing = (state: typeof moved) =>
    state.queue[state.playbackOrder[state.currentIndex] ?? -1]?.entryId;
  assert.equal(transferAck(sent, before, playing(before), 1).ack, undefined);
  assert.equal(transferAck(sent, moved, playing(moved), 1).ack, 9);

  const replaced = queueReducer(moved, { type: "PLAY_QUEUE", tracks: [song("other")] });
  assert.deepEqual(transferAck(sent, replaced, playing(replaced), 1), {
    took: null,
    ack: undefined,
  });

  const library = {
    transfer: 4,
    first: before.nextEntryId,
    last: null,
    library: { label: "Songs", spec: { genre: "Rock" }, request: 1 },
  };
  const otherMusic = queueReducer(before, { type: "PLAY_QUEUE", tracks: [song("x")] });
  assert.equal(transferAck(library, otherMusic, playing(otherMusic), 1).took, null);
  const songs = queueReducer(before, {
    type: "PLAY_QUEUE",
    tracks: [song("s1"), song("s2")],
    source: {
      type: "native-library",
      id: "library",
      label: "Songs",
      libraryQueue: { genre: "Rock", nextOffset: 2 },
    },
  });
  const sameLabel = queueReducer(before, {
    type: "PLAY_QUEUE",
    tracks: [song("j1")],
    source: {
      type: "native-library",
      id: "library",
      label: "Songs",
      libraryQueue: { genre: "Jazz" },
    },
  });
  assert.equal(transferAck(library, sameLabel, playing(sameLabel), 1).took, null);
  assert.equal(transferAck(library, songs, playing(songs), 2).took, null);
  const bound = transferAck(library, songs, playing(songs), 1);
  assert.equal(bound.ack, 4);
  assert.equal(bound.took?.last, songs.nextEntryId - 1);
});

test("Play here pauses the source only for the music it handed over, and only for a minute", () => {
  const handed = { deviceId: "laptop", transfer: 7, until: 1000, first: 5, last: 8 };
  assert.deepEqual(handedOrigin(handed, "q6", 500), {
    stale: false,
    live: "laptop",
    owner: "laptop",
    transfer: 7,
  });
  assert.equal(handedOrigin(handed, "q6", 1500).live, null);
  assert.equal(handedOrigin(handed, "q6", 1500).owner, "laptop");
  assert.equal(handedOrigin(handed, "q3", 500).stale, false);
  assert.deepEqual(handedOrigin(handed, "q9", 500), {
    stale: true,
    live: null,
    owner: null,
    transfer: 7,
  });
  assert.equal(handedOrigin(null, "q6", 500).live, null);
});

test("the controller's position runs on while playing and stops at the end", () => {
  const state = {
    track: null,
    playing: true,
    position: 10,
    duration: 12,
    volume: 1,
    muted: false,
    blocked: false,
  };
  assert.equal(remotePosition(state, 1000, 2500), 11.5);
  assert.equal(remotePosition(state, 1000, 9000), 12);
  assert.equal(remotePosition({ ...state, playing: false }, 1000, 9000), 10);
});

test("devices with the same name show part of their ID", () => {
  const laptop = { id: "Aurral web 3f2a9c1b", name: "Aurral web" };
  assert.equal(deviceLabel(laptop, ["Aurral web", "Aurral web"]), "Aurral web · 9c1b");
  assert.equal(deviceLabel(laptop, ["Aurral web", "Aurral Pocket"]), "Aurral web");
});

test("devices are named after their browser and system", () => {
  const cases: [Parameters<typeof browserDeviceName>[0], string][] = [
    [
      {
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
      },
      "Chrome on Mac",
    ],
    [
      {
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15",
        touch: true,
      },
      "Safari on iPad",
    ],
    [
      {
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/142.0 Mobile/15E148 Safari/604.1",
      },
      "Chrome on iPhone",
    ],
    [
      {
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0",
      },
      "Edge on Windows",
    ],
    [
      { userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0" },
      "Firefox on Linux",
    ],
    [
      {
        userAgent:
          "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36",
        installed: true,
      },
      "Aurral on Android",
    ],
    [{ userAgent: "curious-client/1.0" }, "Aurral web"],
  ];
  for (const [input, name] of cases) assert.equal(browserDeviceName(input), name);
});
