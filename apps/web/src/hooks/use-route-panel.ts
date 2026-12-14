"use client";

import { useCallback, useLayoutEffect, useRef } from "react";
import { usePathname, useRouter } from "next/navigation";

/** The app shell's home route: the notebooks, note list and editor, with no page over them. */
const HOME_PATH = "/";

export interface RoutePanel {
  /** A page of the (app) route group other than `/` (such as `/admin/stats`) is open. */
  routePanelOpen: boolean;
  /** Returns to `/` when a route panel is open, by soft navigation; does nothing otherwise. */
  closeRoutePanel: () => void;
}

/**
 * Whether the app shell shows a route panel: a page of the (app) route group, rendered
 * in the editor's column in place of the editor. `/` renders nothing there, so the
 * editor shows. A null pathname (outside the App Router) counts as no panel.
 *
 * `closeRoutePanel` reads the pathname of the last commit, not of the render that
 * created it, so a handler that runs after an awaited request still sees whether a
 * panel is open now. It soft-navigates, as the admin ✕ button does: the (app) layout
 * stays mounted, so the selected notebook and note are kept.
 */
export function useRoutePanel(): RoutePanel {
  const pathname = usePathname();
  const router = useRouter();
  const routePanelOpen = pathname !== null && pathname !== HOME_PATH;

  const openRef = useRef(routePanelOpen);
  useLayoutEffect(() => {
    openRef.current = routePanelOpen;
  }, [routePanelOpen]);

  const closeRoutePanel = useCallback(() => {
    if (openRef.current) router.push(HOME_PATH);
  }, [router]);

  return { routePanelOpen, closeRoutePanel };
}
