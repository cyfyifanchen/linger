import { useCallback, useSyncExternalStore } from "react";

/** Refresh on the deadline even if the Room event is delayed or the tab slept. */
export function useDecisionExpired(expiresAt?: string) {
  const deadline = expiresAt ? Date.parse(expiresAt) : NaN;
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!Number.isFinite(deadline) || deadline <= Date.now()) return () => {};
      let timer: number;
      function check() {
        window.clearTimeout(timer);
        const remaining = deadline - Date.now();
        if (remaining <= 0) notify();
        else
          timer = window.setTimeout(check, Math.min(remaining, 2_147_483_647));
      }
      check();
      window.addEventListener("focus", check);
      document.addEventListener("visibilitychange", check);
      return () => {
        window.clearTimeout(timer);
        window.removeEventListener("focus", check);
        document.removeEventListener("visibilitychange", check);
      };
    },
    [deadline],
  );
  return useSyncExternalStore(subscribe, () => deadline <= Date.now());
}
