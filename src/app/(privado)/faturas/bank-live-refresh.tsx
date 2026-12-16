"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** Refresh local observations; this does not request a new bank synchronization. */
export function BankLiveRefresh() {
  const router = useRouter();
  useEffect(() => {
    let lastRefresh = 0;
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && focused.matches('input, textarea, select, [contenteditable="true"]')) return;
      if (document.querySelector('form [aria-busy="true"]')) return;
      const now = Date.now();
      if (now - lastRefresh < 5_000) return;
      lastRefresh = now;
      router.refresh();
    };
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [router]);
  return null;
}
