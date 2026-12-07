import { useState } from "react";
import {
  useAudioOutput,
  useAudioQueue,
  type AudioOutputValue,
} from "../contexts/audioQueueContext";
import { classifyOutputDevice } from "../utils/audioOutput.ts";
import { formatRelativeTime } from "../utils/dateTime.ts";
import { formatPlaybackTime } from "../utils/playbackTime.ts";
import { LibraryItemMenu, type LibraryMenuItem } from "./LibraryItemMenu";
import TooltipButton from "./TooltipButton";
import {
  Airplay,
  Devices,
  Headphones,
  Monitor,
  Play,
  SlidersHorizontal,
  Volume2,
  X,
} from "./icons";

type AudioQueue = ReturnType<typeof useAudioQueue>;
type QueueElsewhere = NonNullable<AudioQueue["queueElsewhere"]>;
type Device = AudioQueue["devices"][number];

function devicesStateClass(isRouted: boolean, hasQueueElsewhere: boolean) {
  if (isRouted) return "player-devices--active";
  if (hasQueueElsewhere) return "player-devices--pending";
  return "";
}

function devicesTriggerLabel(
  output: AudioOutputValue,
  hasLocalOutputs: boolean,
  queueElsewhere: QueueElsewhere | null,
  hasPlayers: boolean,
) {
  if (output.airplayWireless) return "Playing via AirPlay";
  if (output.selectedLabel) return `Audio output: ${output.selectedLabel}`;
  if (queueElsewhere && !hasLocalOutputs && !output.airplayAvailable) {
    return `Pick up from ${queueElsewhere.device}`;
  }
  if (hasPlayers) return "Devices";
  if (output.airplayAvailable && !hasLocalOutputs) return "AirPlay";
  return "Audio output";
}

const remoteItems = (queue: AudioQueue, label: string): LibraryMenuItem[] => [
  {
    id: "play-here",
    label: "Play here",
    description: `Move playback from ${label} to this device`,
    icon: Play,
    closeBeforeSelect: true,
    onSelect: queue.playHere,
  },
  {
    id: "stop-controlling",
    label: "Stop controlling",
    description: `Keep ${label} playing`,
    icon: X,
    closeBeforeSelect: true,
    onSelect: queue.stopControlling,
  },
];

function playerItem(device: Device, queue: AudioQueue, separatorBefore: boolean): LibraryMenuItem {
  const choices: LibraryMenuItem[] = [];
  if (device.title) {
    choices.push({
      id: `control-${device.id}`,
      label: "Control",
      description: "Use this player as a remote",
      icon: SlidersHorizontal,
      closeBeforeSelect: true,
      onSelect: () => queue.controlDevice(device.id),
    });
  }
  if (queue.isActive && !queue.remoteDevice) {
    choices.push({
      id: `play-there-${device.id}`,
      label: "Play there",
      description: "Move what's playing here to that device",
      icon: Play,
      closeBeforeSelect: true,
      onSelect: () => queue.playThere(device.id),
    });
  }
  return {
    id: `device-${device.id}`,
    label: device.label,
    description: device.title
      ? `${device.playing ? "Playing" : "Paused"} · ${device.title}`
      : "Nothing playing",
    icon: Monitor,
    separatorBefore,
    ...(choices.length > 0 ? { submenuItems: choices } : { disabled: true }),
  };
}

function buildPlayerItems(queue: AudioQueue, players: Device[]): LibraryMenuItem[] {
  const items = queue.remoteDevice ? remoteItems(queue, queue.remoteDevice.label) : [];
  const before = items.length > 0;
  players.forEach((device, index) => {
    items.push(playerItem(device, queue, before && index === 0));
  });
  return items;
}

function buildNativePickerItems(output: AudioOutputValue): LibraryMenuItem[] {
  const items: LibraryMenuItem[] = [];
  if (output.selectedSinkId) {
    items.push({
      id: "output-default",
      label: "System default",
      description: output.defaultLabel ?? undefined,
      icon: Volume2,
      radio: true,
      selected: false,
      onSelect: () => output.selectOutput(""),
    });
    const selectedName = output.selectedLabel ?? "External speaker";
    items.push({
      id: "output-selected",
      label: selectedName,
      icon: classifyOutputDevice(selectedName) === "headphones" ? Headphones : Volume2,
      radio: true,
      selected: true,
      closeBeforeSelect: true,
      onSelect: () => output.chooseOutputNative(),
    });
  }
  items.push({
    id: "output-choose",
    label: "Choose speaker…",
    description: output.selectedSinkId ? undefined : (output.defaultLabel ?? "System default"),
    icon: Volume2,
    closeBeforeSelect: true,
    onSelect: () => output.chooseOutputNative(),
  });
  return items;
}

function buildPermissionItems(output: AudioOutputValue): LibraryMenuItem[] {
  const items: LibraryMenuItem[] = [];
  if (output.selectedSinkId) {
    items.push({
      id: "output-default",
      label: "System default",
      icon: Volume2,
      radio: true,
      selected: false,
      onSelect: () => output.selectOutput(""),
    });
  }
  items.push({
    id: "output-permission",
    label: "Show speakers…",
    description: "Allow access to list devices",
    icon: Volume2,
    keepOpen: true,
    onSelect: () => output.requestDeviceListAccess(),
  });
  return items;
}

function buildLocalOutputItems(output: AudioOutputValue): LibraryMenuItem[] {
  if (output.supportsSelectAudioOutput) return buildNativePickerItems(output);
  if (output.needsPermission) return buildPermissionItems(output);

  const items: LibraryMenuItem[] = [
    {
      id: "output-default",
      label: "System default",
      description: output.defaultLabel ?? undefined,
      icon: Volume2,
      radio: true,
      selected: output.selectedSinkId === "",
      onSelect: () => output.selectOutput(""),
    },
  ];
  for (const device of output.devices) {
    items.push({
      id: `output-${device.id}`,
      label: device.label,
      icon: device.kind === "headphones" ? Headphones : Volume2,
      radio: true,
      selected: output.selectedSinkId === device.id,
      onSelect: () => output.selectOutput(device.id, device.label),
    });
  }
  return items;
}

function buildQueuePickupItem(
  queueElsewhere: QueueElsewhere,
  now: number,
  hasOutputControls: boolean,
  hasPriorItems: boolean,
  pickUpQueueElsewhere: () => void,
): LibraryMenuItem {
  return {
    id: "pick-up",
    label: `Pick up from ${queueElsewhere.device}`,
    description: [
      queueElsewhere.title,
      formatPlaybackTime(queueElsewhere.position),
      formatRelativeTime(new Date(Math.min(queueElsewhere.savedAt, now)), {
        now: new Date(now),
      }),
    ].join(" · "),
    icon: Play,
    separatorBefore: hasPriorItems,
    closeBeforeSelect: true,
    onSelect: () => {
      const next = !hasOutputControls
        ? document.activeElement?.closest(".native-library-item-menu")?.nextElementSibling
        : null;
      const target = next?.matches("button") ? next : next?.querySelector("button");
      pickUpQueueElsewhere();
      if (target instanceof HTMLElement) {
        requestAnimationFrame(() => target.focus({ preventScroll: true }));
      }
    },
  };
}

function buildOutputItems(output: AudioOutputValue, hasLocalOutputs: boolean): LibraryMenuItem[] {
  const items: LibraryMenuItem[] = hasLocalOutputs ? buildLocalOutputItems(output) : [];
  if (output.airplayAvailable) {
    items.push({
      id: "output-airplay",
      label: "AirPlay",
      icon: Airplay,
      selected: output.airplayWireless,
      separatorBefore: items.length > 0,
      closeBeforeSelect: true,
      onSelect: () => output.showAirPlayPicker(),
    });
  }
  return items;
}

function buildDevicesMenuItems(
  playerItems: LibraryMenuItem[],
  outputItems: LibraryMenuItem[],
  pickUp: QueueElsewhere | null,
  now: number,
  pickUpQueueElsewhere: () => void,
): LibraryMenuItem[] {
  const [firstOutput, ...restOutputs] = outputItems;
  const items = [...playerItems];
  if (firstOutput)
    items.push({ ...firstOutput, separatorBefore: items.length > 0 }, ...restOutputs);
  if (pickUp) {
    items.push(
      buildQueuePickupItem(pickUp, now, items.length > 0, items.length > 0, pickUpQueueElsewhere),
    );
  }
  return items;
}

const offlineQueue = (queue: AudioQueue) =>
  queue.queueElsewhere &&
  !queue.remoteDevice &&
  !queue.devices.some(({ id }) => id === queue.queueElsewhere?.deviceId)
    ? queue.queueElsewhere
    : null;

const hasLocalOutputsFor = (output: AudioOutputValue) =>
  output.supportsSinkId &&
  (output.supportsSelectAudioOutput || output.devices.length > 0 || output.needsPermission);

function devicesMenu(queue: AudioQueue, output: AudioOutputValue) {
  const players = queue.devices.filter(({ id }) => id !== queue.remoteDevice?.id);
  const hasLocalOutputs = !queue.remoteDevice && hasLocalOutputsFor(output);
  return {
    hasLocalOutputs,
    playerItems: buildPlayerItems(queue, players),
    outputItems: queue.remoteDevice ? [] : buildOutputItems(output, hasLocalOutputs),
    pickUp: offlineQueue(queue),
  };
}

function devicesTrigger(
  queue: AudioQueue,
  output: AudioOutputValue,
  { hasLocalOutputs, playerItems, pickUp }: ReturnType<typeof devicesMenu>,
) {
  const remote = queue.remoteDevice;
  const isRouted = Boolean(remote) || Boolean(output.selectedSinkId) || output.airplayWireless;
  return {
    className: ["player-devices", devicesStateClass(isRouted, Boolean(pickUp))]
      .filter(Boolean)
      .join(" "),
    label: remote
      ? `Controlling ${remote.label}`
      : devicesTriggerLabel(output, hasLocalOutputs, pickUp, playerItems.length > 0),
  };
}

export default function PlayerDevicesButton({ className }: { className: string }) {
  const queue = useAudioQueue();
  const output = useAudioOutput();
  const [now, setNow] = useState(Date.now);
  const menu = devicesMenu(queue, output);
  const { playerItems, outputItems, pickUp } = menu;
  const items = buildDevicesMenuItems(
    playerItems,
    outputItems,
    pickUp,
    now,
    queue.pickUpQueueElsewhere,
  );
  if (items.length === 0) return null;

  const trigger = devicesTrigger(queue, output, menu);
  const triggerClassName = `${className} ${trigger.className}`;

  if (items.length === 1 && items[0]?.id === "output-airplay") {
    return (
      <TooltipButton
        label={trigger.label}
        tooltipPlacement="top"
        className={triggerClassName}
        aria-pressed={output.airplayWireless}
        onClick={(event) => {
          event.stopPropagation();
          output.showAirPlayPicker();
        }}
      >
        <Airplay aria-hidden="true" />
      </TooltipButton>
    );
  }

  return (
    <LibraryItemMenu
      label={trigger.label}
      menuLabel="Devices"
      triggerLabel={trigger.label}
      triggerIcon={<Devices aria-hidden="true" />}
      triggerClassName={triggerClassName}
      contextMenu={false}
      tooltipPlacement="top"
      onMenuOpen={() => {
        setNow(Date.now());
        if (output.supportsSinkId) void output.refreshDevices();
      }}
      items={items}
    />
  );
}
