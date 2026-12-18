import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Monitor, Smartphone } from "lucide-react";
import { Result } from "better-result";
import type { SignedInDevice } from "../http";
import { relativeThreadTime } from "../thread-metadata";
import { ErrorNotice, Modal } from "./ui";
import { SkeletonRows } from "./ui/skeleton";
import { Button } from "./ui/button";

const WEEK_MS = 7 * 24 * 60 * 60_000;

function lastUsed(at: number, now: number): string {
  const time = relativeThreadTime(at, now);
  if (time === "Now") return "Last used just now";
  // Older times are calendar dates.
  return now - at < WEEK_MS ? `Last used ${time} ago` : `Last used ${time}`;
}

function DeviceRow({
  device,
  now,
  disabled,
  signingOut,
  onSignOut,
}: {
  device: SignedInDevice;
  now: number;
  disabled: boolean;
  signingOut: boolean;
  onSignOut: () => void;
}) {
  const Icon = device.mobile ? Smartphone : Monitor;
  return (
    <li className="flex items-center gap-3 py-2 text-sm">
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="truncate">{device.name}</div>
        <div className="truncate text-muted-foreground">
          {device.current ? "This device" : lastUsed(device.lastUsedAt, now)}
        </div>
      </div>
      <Button
        variant="outline"
        size="sm"
        aria-label={signingOut ? `Signing out ${device.name}` : `Sign out ${device.name}`}
        disabled={disabled}
        onClick={onSignOut}
      >
        {signingOut ? "Signing out…" : "Sign out"}
      </Button>
    </li>
  );
}

export function SignedInDevices({
  load,
  signOutDevice,
  signOutAll,
  onSignedOut,
}: {
  load: (signal?: AbortSignal) => Promise<SignedInDevice[]>;
  signOutDevice: (id: string) => Promise<Result<void, Error>>;
  signOutAll: () => Promise<Result<void, Error>>;
  onSignedOut: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string>();
  const devices = useQuery({
    queryKey: ["signed-in-devices"],
    queryFn: ({ signal }) => load(signal),
    staleTime: 0,
  });
  const removing = useMutation({
    mutationFn: async (device: SignedInDevice) => {
      if (!device.current) return signOutDevice(device.id);
      await onSignedOut();
      return Result.ok();
    },
    onSuccess: async (result) => {
      if (result.isErr()) setError(result.error.message);
      await devices.refetch();
    },
    onError: (failure) => setError(failure.message),
  });
  const ending = useMutation({
    mutationFn: signOutAll,
    onSuccess: async (result) => {
      if (result.isErr()) {
        setError(result.error.message);
        return;
      }
      await onSignedOut();
    },
    onError: (failure) => setError(failure.message),
    onSettled: () => setConfirming(false),
  });
  return (
    <section aria-label="Signed-in devices">
      <ErrorNotice message={error} onDismiss={error ? () => setError(undefined) : undefined} />
      <div className="settings-row flex items-start justify-between gap-6">
        <div className="settings-row-description min-w-0">
          <span>Signed-in devices</span>
          <p className="muted text-muted-foreground">
            Devices stay signed in for 90 days after you last use them.
          </p>
        </div>
        <Button variant="outline" disabled={removing.isPending} onClick={() => setConfirming(true)}>
          Sign out all devices
        </Button>
      </div>
      {devices.isPending ? <SkeletonRows label="Loading devices" rows={2} /> : null}
      {devices.isError ? (
        <p role="alert" className="mt-4 text-sm text-muted-foreground">
          Could not load your devices.
        </p>
      ) : null}
      {devices.data ? (
        <ul className="m-0 mt-4 list-none p-0">
          {devices.data.map((device) => (
            <DeviceRow
              key={device.id}
              device={device}
              now={devices.dataUpdatedAt}
              disabled={removing.isPending || ending.isPending}
              signingOut={removing.isPending && removing.variables.id === device.id}
              onSignOut={() => {
                setError(undefined);
                removing.mutate(device);
              }}
            />
          ))}
        </ul>
      ) : null}
      <Modal
        open={confirming}
        title="Sign out all devices?"
        onClose={() => {
          if (!ending.isPending) setConfirming(false);
        }}
      >
        <p>You will need to sign in again on every device, including this one.</p>
        <div className="dialog-actions flex justify-end gap-2 mt-6">
          <Button
            variant="secondary"
            className="gap-2 rounded-sm px-4"
            disabled={ending.isPending}
            onClick={() => setConfirming(false)}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            className="gap-2 rounded-sm px-4"
            disabled={ending.isPending}
            onClick={() => {
              setError(undefined);
              ending.mutate();
            }}
          >
            {ending.isPending ? "Signing out…" : "Sign out all devices"}
          </Button>
        </div>
      </Modal>
    </section>
  );
}
