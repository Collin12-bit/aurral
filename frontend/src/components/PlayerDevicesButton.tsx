import { useState } from "react";
import { useAudioQueue } from "../contexts/audioQueueContext";
import { formatRelativeTime } from "../utils/dateTime.ts";
import { formatPlaybackTime } from "../utils/playbackTime.ts";
import { LibraryItemMenu, type LibraryMenuItem } from "./LibraryItemMenu";
import { Devices, Monitor, Play, SlidersHorizontal, X } from "./icons";

export default function PlayerDevicesButton({ className }: { className: string }) {
  const {
    isActive,
    queueElsewhere,
    pickUpQueueElsewhere,
    devices,
    remoteDevice,
    controlDevice,
    stopControlling,
    playHere,
    playThere,
  } = useAudioQueue();
  const [now, setNow] = useState(Date.now);
  const items: LibraryMenuItem[] = [];

  if (remoteDevice) {
    items.push(
      {
        id: "play-here",
        label: "Play here",
        description: `Move playback from ${remoteDevice.label} to this device`,
        icon: Play,
        closeBeforeSelect: true,
        onSelect: playHere,
      },
      {
        id: "stop-controlling",
        label: "Stop controlling",
        description: `Keep ${remoteDevice.label} playing`,
        icon: X,
        closeBeforeSelect: true,
        onSelect: stopControlling,
      },
    );
  }

  for (const device of devices) {
    if (device.id === remoteDevice?.id) continue;
    const control: LibraryMenuItem = {
      id: `control-${device.id}`,
      label: "Control",
      description: "Use this player as a remote",
      icon: SlidersHorizontal,
      closeBeforeSelect: true,
      onSelect: () => controlDevice(device.id),
    };
    const canMove = isActive && !remoteDevice;
    const playThereItem: LibraryMenuItem = {
      id: `play-there-${device.id}`,
      label: "Play there",
      description: "Move what's playing here to that device",
      icon: Play,
      closeBeforeSelect: true,
      onSelect: () => playThere(device.id),
    };
    const choices = [...(device.title ? [control] : []), ...(canMove ? [playThereItem] : [])];
    items.push({
      id: `device-${device.id}`,
      label: device.label,
      description: device.title
        ? `${device.playing ? "Playing" : "Paused"} · ${device.title}`
        : "Nothing playing",
      icon: Monitor,
      separatorBefore: items.length > 0 && !items.some(({ id }) => id.startsWith("device-")),
      ...(choices.length > 0 ? { submenuItems: choices } : { disabled: true }),
    });
  }

  const offline =
    queueElsewhere && !devices.some((device) => device.id === queueElsewhere.deviceId);
  if (queueElsewhere && offline && !remoteDevice) {
    items.push({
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
      separatorBefore: items.length > 0,
      closeBeforeSelect: true,
      onSelect: () => {
        const next = document.activeElement?.closest(
          ".native-library-item-menu",
        )?.nextElementSibling;
        const target = next?.matches("button") ? next : next?.querySelector("button");
        pickUpQueueElsewhere();
        if (target instanceof HTMLElement) {
          requestAnimationFrame(() => target.focus({ preventScroll: true }));
        }
      },
    });
  }

  if (items.length === 0) return null;
  const label = remoteDevice
    ? `Controlling ${remoteDevice.label}`
    : items.length === 1 && queueElsewhere && offline
      ? `Pick up from ${queueElsewhere.device}`
      : "Devices";
  return (
    <LibraryItemMenu
      label={label}
      menuLabel="Devices"
      triggerLabel={label}
      triggerIcon={<Devices aria-hidden="true" />}
      triggerClassName={`${className} player-devices${remoteDevice ? " is-active" : ""}`}
      contextMenu={false}
      tooltipPlacement="top"
      onMenuOpen={() => setNow(Date.now())}
      items={items}
    />
  );
}
