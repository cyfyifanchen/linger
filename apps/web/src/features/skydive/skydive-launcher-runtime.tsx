import { Settings01Icon, StopIcon } from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { SkydiveBrandIcon } from "./skydive-brand-icon";
import {
  getSkydiveBridge,
  type SkydiveAnchor,
  type SkydiveLauncherState,
  type SkydiveStatus,
} from "./skydive-bridge";
import { skydiveMessages as m } from "./skydive.messages";

function measureAnchor(element: HTMLElement | null): SkydiveAnchor | undefined {
  if (!element) return undefined;
  const rect = element.getBoundingClientRect();
  const diameter = Math.round(Math.max(rect.width, rect.height));
  return {
    x: Math.round(rect.left + rect.width / 2),
    y: Math.round(rect.top + rect.height / 2),
    ...(diameter >= 1 ? { diameter } : {}),
  };
}

function launcherLabelKey(state: SkydiveLauncherState) {
  switch (state) {
    case "visible":
      return m.hideSkydive;
    case "working":
      return m.stopSkydive;
    default:
      return m.openSkydive;
  }
}

export function SkydiveLauncherRuntime({ tenantId }: { tenantId: string }) {
  const t = useT();
  const [bridge] = useState(getSkydiveBridge);
  const [status, setStatus] = useState<SkydiveStatus>();
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    if (!bridge) return;
    let active = true;
    void bridge
      .getStatus()
      .then((next) => {
        if (active) setStatus(next);
      })
      .catch(() => undefined);
    const unsubscribe = bridge.onStatus((next) => {
      if (!active) return;
      setStatus(next);
      setActionError(next.error ?? null);
    });
    return () => {
      active = false;
      mountedRef.current = false;
      unsubscribe();
    };
  }, [bridge]);

  const handleCycle = useCallback(() => {
    if (!bridge || !status || pending) return;
    setPending(true);
    setActionError(null);
    let action: Promise<void>;
    if (status.state === "closed") {
      action = bridge.open(measureAnchor(buttonRef.current));
    } else if (status.state === "visible") {
      action = bridge.hide();
    } else {
      action = bridge.stop();
    }
    void action
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        const message =
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : "__fallback__";
        setActionError(message);
      })
      .finally(() => {
        if (mountedRef.current) setPending(false);
      });
  }, [bridge, pending, status]);

  if (!bridge || !status?.available) return null;

  const actionLabel = t(launcherLabelKey(status.state));
  const resolvedError = actionError
    ? actionError === "__fallback__"
      ? t(m.actionFailed)
      : actionError
    : status.error;

  return (
    <div
      aria-label={t(m.launcherGroup)}
      className="flex flex-col items-center gap-1.5"
      role="group"
    >
      <button
        aria-label={actionLabel}
        className={cn(
          "relative inline-flex size-7 shrink-0 items-center justify-center rounded-[8px] bg-card text-foreground shadow-outline transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50",
          resolvedError
            ? "ring-1 ring-app-danger"
            : status.state === "working" && "ring-1 ring-app-info",
        )}
        data-error={resolvedError ? "true" : undefined}
        data-skydive-launcher=""
        data-state={status.state}
        disabled={pending}
        onClick={handleCycle}
        ref={buttonRef}
        title={resolvedError ? `${actionLabel}: ${resolvedError}` : actionLabel}
        type="button"
      >
        {status.state === "working" ? (
          <Icon icon={StopIcon} size={13} />
        ) : (
          <SkydiveBrandIcon className="size-6 rounded-[6px]" />
        )}
        {resolvedError ? (
          <span
            aria-hidden="true"
            className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-app-danger ring-2 ring-app-sidebar"
          />
        ) : status.state !== "closed" ? (
          <span
            aria-hidden="true"
            className={cn(
              "absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2 ring-app-sidebar",
              status.state === "working"
                ? "animate-pulse bg-app-info motion-reduce:animate-none"
                : "bg-app-success",
            )}
          />
        ) : null}
        <span className="sr-only">{actionLabel}</span>
      </button>
      {resolvedError ? (
        <span className="sr-only" role="alert">
          {resolvedError}
        </span>
      ) : null}
      <Link
        aria-label={t(m.openSettings)}
        className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        title={t(m.openSettings)}
        to={`/t/${encodeURIComponent(tenantId)}/settings/skydive`}
      >
        <Icon icon={Settings01Icon} size={12} />
      </Link>
    </div>
  );
}

export default SkydiveLauncherRuntime;
