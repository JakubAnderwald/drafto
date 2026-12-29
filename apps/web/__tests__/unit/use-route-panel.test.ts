import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

const navigation = vi.hoisted(() => ({
  pathname: "/" as string | null,
  push: vi.fn(),
}));

vi.mock("next/navigation", () => {
  // One router object, as Next's useRouter returns a stable instance.
  const router = { push: navigation.push };
  return {
    usePathname: () => navigation.pathname,
    useRouter: () => router,
  };
});

import { useRoutePanel } from "@/hooks/use-route-panel";

describe("useRoutePanel", () => {
  beforeEach(() => {
    navigation.pathname = "/";
    navigation.push.mockClear();
  });

  it.each(["/admin", "/admin/stats"])("reports a route panel open on %s", (pathname) => {
    navigation.pathname = pathname;
    const { result } = renderHook(() => useRoutePanel());
    expect(result.current.routePanelOpen).toBe(true);
  });

  it("reports no route panel on /", () => {
    const { result } = renderHook(() => useRoutePanel());
    expect(result.current.routePanelOpen).toBe(false);
  });

  it("reports no route panel when the pathname is null", () => {
    navigation.pathname = null;
    const { result } = renderHook(() => useRoutePanel());
    expect(result.current.routePanelOpen).toBe(false);
  });

  it("closeRoutePanel navigates to / when a route panel is open", () => {
    navigation.pathname = "/admin/stats";
    const { result } = renderHook(() => useRoutePanel());

    act(() => result.current.closeRoutePanel());

    expect(navigation.push).toHaveBeenCalledTimes(1);
    expect(navigation.push).toHaveBeenCalledWith("/");
  });

  it("closeRoutePanel does nothing on /", () => {
    const { result } = renderHook(() => useRoutePanel());

    act(() => result.current.closeRoutePanel());

    expect(navigation.push).not.toHaveBeenCalled();
  });

  it("closeRoutePanel follows the pathname of the latest commit", () => {
    const { result, rerender } = renderHook(() => useRoutePanel());
    // A handler that captured closeRoutePanel on `/` and runs after a panel opened.
    const closeCapturedOnHome = result.current.closeRoutePanel;

    navigation.pathname = "/admin";
    rerender();
    act(() => closeCapturedOnHome());
    expect(navigation.push).toHaveBeenCalledWith("/");

    navigation.push.mockClear();
    navigation.pathname = "/";
    rerender();
    act(() => closeCapturedOnHome());
    expect(navigation.push).not.toHaveBeenCalled();
  });

  it("keeps closeRoutePanel stable while the router is", () => {
    const { result, rerender } = renderHook(() => useRoutePanel());
    const first = result.current.closeRoutePanel;

    navigation.pathname = "/admin/stats";
    rerender();

    expect(result.current.closeRoutePanel).toBe(first);
  });
});
