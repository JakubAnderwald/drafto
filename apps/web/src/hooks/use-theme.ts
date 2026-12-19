"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  syncThemeColorMeta,
  THEME_STORAGE_KEY as STORAGE_KEY,
  type ResolvedTheme,
} from "@/lib/theme/theme-chrome";

export type Theme = "light" | "dark" | "system";
export type { ResolvedTheme };

function getStoredTheme(): Theme {
  if (typeof window === "undefined") return "system";
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === "light" || stored === "dark" || stored === "system") return stored;
  } catch {
    // localStorage may not be available in some environments
  }
  return "system";
}

function getSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function resolveTheme(theme: Theme): ResolvedTheme {
  return theme === "system" ? getSystemTheme() : theme;
}

function applyTheme(resolved: ResolvedTheme) {
  if (typeof document === "undefined") return;
  // `color-scheme` follows the class through globals.css; the meta needs setting.
  document.documentElement.classList.toggle("dark", resolved === "dark");
  syncThemeColorMeta(resolved);
}

/**
 * The external store's snapshot: the preference and what it resolves to. Under "system" the
 * resolved theme changes with the OS while the preference stays put, so both have to be in the
 * snapshot for `useSyncExternalStore` to re-render consumers on an OS change. The object is
 * immutable and replaced only when a field changes, so `getSnapshot` returns a stable reference.
 */
interface ThemeSnapshot {
  readonly theme: Theme;
  readonly resolvedTheme: ResolvedTheme;
}

/** What the server renders, and what the client hydrates against. */
const SERVER_SNAPSHOT: ThemeSnapshot = { theme: "system", resolvedTheme: "light" };

function readClientSnapshot(): ThemeSnapshot {
  const theme = getStoredTheme();
  return { theme, resolvedTheme: resolveTheme(theme) };
}

// External store for theme preference
let listeners: Array<() => void> = [];
let snapshot: ThemeSnapshot =
  typeof window !== "undefined" ? readClientSnapshot() : SERVER_SNAPSHOT;

function subscribe(listener: () => void): () => void {
  listeners = [...listeners, listener];
  return () => {
    listeners = listeners.filter((l) => l !== listener);
  };
}

function getSnapshot(): ThemeSnapshot {
  return snapshot;
}

function getServerSnapshot(): ThemeSnapshot {
  return SERVER_SNAPSHOT;
}

function notifyListeners() {
  listeners.forEach((l) => l());
}

/** Replaces the snapshot when either field differs from it. Returns whether it did. */
function updateSnapshot(theme: Theme, resolvedTheme: ResolvedTheme): boolean {
  if (snapshot.theme === theme && snapshot.resolvedTheme === resolvedTheme) return false;
  snapshot = { theme, resolvedTheme };
  return true;
}

/** Re-resolves the current preference, applies it, and notifies if the snapshot changed. */
function refreshResolvedTheme() {
  const resolved = resolveTheme(snapshot.theme);
  applyTheme(resolved);
  if (updateSnapshot(snapshot.theme, resolved)) notifyListeners();
}

function setThemeInternal(theme: Theme) {
  const resolved = resolveTheme(theme);
  updateSnapshot(theme, resolved);
  applyTheme(resolved);
  try {
    if (typeof window !== "undefined") {
      localStorage.setItem(STORAGE_KEY, theme);
    }
  } catch {
    // localStorage may not be available in some environments
  }
  notifyListeners();
}

export function useTheme() {
  const { theme, resolvedTheme } = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  // Follow system preference changes when theme is "system". Every consumer adds a handler;
  // the first one to run updates the snapshot, and the rest find it unchanged.
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = () => {
      if (snapshot.theme === "system") refreshResolvedTheme();
    };
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  // Apply theme on mount, re-resolving in case the OS changed after the module loaded.
  useEffect(() => {
    refreshResolvedTheme();
  }, []);

  const setTheme = useCallback((newTheme: Theme) => {
    setThemeInternal(newTheme);
  }, []);

  return { theme, resolvedTheme, setTheme } as const;
}
