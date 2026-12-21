import type { RefObject } from "react";
import { getSkydiveBridge } from "@/features/skydive/skydive-bridge";

type StopMicrophone = () => Promise<void>;
export type VoicePublisherLease = (() => void | Promise<void>) & {
  beforeRelease?: (stop: StopMicrophone) => () => void;
};

/** Detach synchronously so a late acknowledgement cannot clear a newer lease. */
export function releaseVoicePublisherLease(
  ref: RefObject<VoicePublisherLease | undefined>,
) {
  const release = ref.current;
  ref.current = undefined;
  return release?.();
}

function microphoneBridge() {
  const bridge = getSkydiveBridge();
  // Browsers and older shells expose neither method.
  return bridge?.tryAcquireMicrophone || bridge?.releaseMicrophone
    ? bridge
    : undefined;
}

/** Keep the owner's cleanup hooks when a composer wraps its release callback. */
export function composerMicrophoneLease(
  lease: VoicePublisherLease,
  release = async () => lease(),
) {
  return Object.assign(release, { beforeRelease: lease.beforeRelease });
}

export function beforeVoiceMicrophoneRelease(
  lease: VoicePublisherLease | undefined,
  stop: StopMicrophone,
) {
  if (!lease?.beforeRelease && microphoneBridge())
    throw new DOMException("Microphone lease missing", "AbortError");
  return lease?.beforeRelease?.(stop);
}

// Web Locks serialize this tenant's publishers. The desktop additionally
// arbitrates the physical device across tenants and the native companion.
export async function tryAcquireVoicePublisherLease(
  tenantId: string,
  locks = globalThis.navigator?.locks,
): Promise<VoicePublisherLease | undefined> {
  const unlock = locks
    ? await tryAcquireWebLock(tenantId, locks)
    : () => undefined;
  if (!unlock) return;
  const bridge = microphoneBridge();
  if (!bridge) return unlock;
  if (
    typeof bridge.tryAcquireMicrophone !== "function" ||
    typeof bridge.releaseMicrophone !== "function"
  ) {
    await unlock();
    return;
  }
  let id: string | undefined;
  try {
    id = await bridge.tryAcquireMicrophone();
  } catch {
    // A failed IPC request must not fall through into unowned capture.
  }
  if (!id || typeof id !== "string") {
    await unlock();
    return;
  }
  const stops = new Set<StopMicrophone>();
  let closing: Promise<void> | undefined;
  const release = async () => {
    try {
      if (stops.size) await Promise.all([...stops].map((stop) => stop()));
      await bridge.releaseMicrophone!(id);
    } catch {
      // If capture cannot be stopped or IPC is gone, the host retains the
      // reservation until its owner document is destroyed.
    } finally {
      await unlock();
    }
  };
  return Object.assign(() => (closing ??= release()), {
    beforeRelease(stop: StopMicrophone) {
      if (closing)
        throw new DOMException("Microphone lease closed", "AbortError");
      stops.add(stop);
      return () => stops.delete(stop);
    },
  });
}

function tryAcquireWebLock(
  tenantId: string,
  locks: LockManager,
): Promise<(() => Promise<void>) | undefined> {
  return new Promise((resolve, reject) => {
    const request: Promise<void> = locks.request(
      `linger:voice-publisher:${tenantId}`,
      { mode: "exclusive", ifAvailable: true },
      async (lock) => {
        if (!lock) {
          resolve(undefined);
          return;
        }
        await new Promise<void>((release) =>
          resolve(() => {
            release();
            return request;
          }),
        );
      },
    );
    void request.catch(reject);
  });
}
