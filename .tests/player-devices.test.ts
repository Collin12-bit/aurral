import assert from "node:assert/strict";
import { afterEach, test } from "vite-plus/test";
import { isRecord } from "../lib/isRecord.ts";
import { websocketService } from "../backend/services/websocketService.ts";
import { testWebSocketClient } from "./helpers/userFixtures.ts";

type Sent = Record<string, unknown> & { type: string };

function connect(userId: number) {
  const sent: Sent[] = [];
  const client = testWebSocketClient(userId, ["player-devices"], (message) => {
    const parsed: unknown = JSON.parse(String(message));
    if (isRecord(parsed) && typeof parsed.type === "string")
      sent.push({ ...parsed, type: parsed.type });
  });
  websocketService.clients.add(client);
  const say = (message: Record<string, unknown>) =>
    websocketService.handleMessage(client, Buffer.from(JSON.stringify(message)));
  const take = () => sent.splice(0);
  return { client, sent, say, take };
}

const hello = (deviceId: string, active = false) => ({
  type: "device_hello",
  deviceId,
  name: "Aurral web",
  active,
});
const state = (playing: boolean) => ({
  type: "player_state",
  state: {
    track: { title: "Song", artist: "Artist" },
    playing,
    position: 12,
    duration: 200,
    volume: 0.5,
    muted: false,
    blocked: false,
  },
});
const command = (deviceId: string, action = "pause") => ({
  type: "player_command",
  deviceId,
  command: { action },
});
const listIds = (messages: Sent[]) =>
  messages
    .filter((message) => message.type === "device_list")
    .map((message) => (message.devices as { id: string }[]).map((device) => device.id));

afterEach(() => websocketService.clients.clear());

test("devices and commands stay within one user, even with hand-crafted messages", () => {
  const laptop = connect(1);
  const phone = connect(1);
  const stranger = connect(2);
  laptop.say(hello("laptop"));
  assert.deepEqual(listIds(phone.take()), [["laptop"]]);
  assert.deepEqual(listIds(stranger.take()), []);

  laptop.say(state(true));
  assert.equal(phone.take()[0]?.type, "player_state");
  assert.deepEqual(stranger.take(), []);

  laptop.take();
  stranger.say(command("laptop"));
  assert.deepEqual(laptop.take(), []);
  assert.deepEqual(listIds(stranger.take()), [[]]);

  phone.say(command("laptop"));
  const [forwarded] = laptop.take();
  assert.equal(forwarded?.channel, "player-devices");
  assert.equal(forwarded?.type, "player_command");
  assert.deepEqual(forwarded?.command, { action: "pause" });
  assert.equal(forwarded?.from, null);

  phone.say(hello("phone"));
  laptop.take();
  phone.say({
    type: "player_command",
    deviceId: "laptop",
    command: { action: "hand_over", transfer: 7 },
  });
  assert.equal(laptop.take()[0]?.from, "phone");
  phone.say({
    type: "player_command",
    deviceId: "laptop",
    command: { action: "pause", transfer: 7 },
  });
  assert.deepEqual(laptop.take()[0]?.command, { action: "pause", transfer: 7 });
  laptop.say(hello("laptop"));
  phone.take();
  laptop.say({
    type: "player_command",
    deviceId: "phone",
    command: { action: "added", transfer: 7 },
  });
  const [added] = phone.take();
  assert.deepEqual([added?.from, added?.command], ["laptop", { action: "added", transfer: 7 }]);
});

test("invalid player messages and signed-out sockets are ignored", () => {
  const laptop = connect(1);
  const phone = connect(1);
  laptop.say(hello("laptop"));
  phone.take();
  phone.say(command("laptop", "format_disk"));
  phone.say({ type: "player_command", deviceId: "laptop", command: { action: "seek" } });
  phone.say({ ...state(true), state: { playing: true } });
  phone.say({
    type: "player_command",
    deviceId: "laptop",
    command: {
      action: "play_library",
      transfer: 1,
      spec: { status: "everything" },
      label: "x",
      shuffle: false,
      tracks: [],
    },
  });
  assert.deepEqual(
    laptop.take().filter((message) => message.type === "player_command"),
    [],
  );

  for (const streamPath of ["https://elsewhere.example/a", "//elsewhere.example/a", "/x?token=t"]) {
    phone.say({
      type: "player_command",
      deviceId: "laptop",
      command: { action: "enqueue", position: "end", tracks: [{ streamPath, track: {} }] },
    });
  }
  assert.deepEqual(
    laptop.take().filter((message) => message.type === "player_command"),
    [],
  );

  const source = { type: "radio", id: "r1", label: "Song radio", seed: { trackIds: ["t1"] } };
  const tracks = Array.from({ length: 1000 }, (_, index) => ({
    streamPath: `/library/stream/${index}`,
    track: { title: `Song ${index}` },
  }));
  const move = {
    action: "play_tracks",
    transfer: 42,
    tracks,
    start: 999,
    position: 30,
    repeat: "all",
    source,
  };
  phone.say({ type: "player_command", deviceId: "laptop", command: move });
  assert.deepEqual(laptop.take()[0]?.command, move);

  const anonymous = connect(1);
  anonymous.client.user = null;
  anonymous.say(hello("anon"));
  anonymous.say(command("laptop"));
  assert.deepEqual(laptop.take(), []);
  assert.deepEqual(listIds(phone.take()), []);
});

test("the tab that last played holds the device, and a sibling takes over when it leaves", () => {
  const playingTab = connect(1);
  const newTab = connect(1);
  const phone = connect(1);
  playingTab.say(hello("laptop", true));
  playingTab.say(state(true));
  newTab.say(hello("laptop"));
  newTab.say(state(false));
  phone.take();

  phone.say(command("laptop"));
  assert.equal(playingTab.take().at(-1)?.type, "player_command");
  assert.deepEqual(
    newTab.take().filter((message) => message.type === "player_command"),
    [],
  );

  newTab.say(hello("laptop", true));
  phone.take();
  phone.say(command("laptop"));
  assert.equal(newTab.take().at(-1)?.type, "player_command");

  newTab.client.ws.close = () => {};
  websocketService.clients.delete(newTab.client);
  websocketService.playerDevices.left(newTab.client, 1);
  const [list] = phone.take();
  assert.deepEqual(list?.devices, [{ id: "laptop", name: "Aurral web", state: state(true).state }]);
});

test("a device's up next list survives reports that leave it out", () => {
  const laptop = connect(1);
  const phone = connect(1);
  laptop.say(hello("laptop"));
  const upNext = [{ entryId: "e2", autoplay: false, track: { title: "Next" } }];
  laptop.say({ ...state(true), state: { ...state(true).state, upNext } });
  laptop.say(state(false));
  phone.take();
  phone.client.subscriptions.add("player-devices");
  websocketService.playerDevices.subscribed(phone.client);
  const [list] = phone.take();
  assert.deepEqual(list?.devices, [
    { id: "laptop", name: "Aurral web", state: { ...state(false).state, upNext } },
  ]);
});

test("disconnecting a user's sockets removes their devices from the list", () => {
  const laptop = connect(1);
  const phone = connect(1);
  laptop.say(hello("laptop"));
  phone.say(hello("phone"));
  laptop.take();
  laptop.client.ws.close = () => {};
  websocketService.disconnectSession("missing");
  websocketService.disconnect((client) => client === phone.client, 4401, "Signed out");
  assert.deepEqual(listIds(laptop.take()), [["laptop"]]);
});
