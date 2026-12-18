import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { THEME_COLOR } from "@/lib/theme/theme-chrome";

// Mock localStorage for jsdom
const localStorageStore: Record<string, string> = {};
const localStorageMock = {
  getItem: vi.fn((key: string) => localStorageStore[key] ?? null),
  setItem: vi.fn((key: string, value: string) => {
    localStorageStore[key] = value;
  }),
  removeItem: vi.fn((key: string) => {
    delete localStorageStore[key];
  }),
};
Object.defineProperty(window, "localStorage", { value: localStorageMock, writable: true });

let ThemeToggle: typeof import("@/components/ui/theme-toggle").ThemeToggle;
let systemDark: boolean;
let osListeners: Array<() => void>;

/** Flips the mocked OS theme and fires the `change` listeners the hook registered. */
function setOsDark(dark: boolean): void {
  systemDark = dark;
  act(() => {
    osListeners.forEach((listener) => listener());
  });
}

describe("ThemeToggle", () => {
  beforeEach(async () => {
    vi.resetModules();
    delete localStorageStore["theme"];
    localStorageMock.getItem.mockClear();
    localStorageMock.setItem.mockClear();
    document.documentElement.classList.remove("dark");
    document.head.innerHTML = "";
    systemDark = false;
    osListeners = [];

    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === "(prefers-color-scheme: dark)" ? systemDark : false,
        media: query,
        addEventListener: vi.fn((_event: string, listener: () => void) => {
          osListeners.push(listener);
        }),
        removeEventListener: vi.fn((_event: string, listener: () => void) => {
          osListeners = osListeners.filter((l) => l !== listener);
        }),
      })),
    });

    const mod = await import("@/components/ui/theme-toggle");
    ThemeToggle = mod.ThemeToggle;
  });

  it("renders with an accessible label", () => {
    render(<ThemeToggle />);
    const button = screen.getByTestId("theme-toggle");
    expect(button).toBeInTheDocument();
    expect(button).toHaveAttribute("aria-label");
  });

  it("shows sun icon in light mode", () => {
    render(<ThemeToggle />);
    const button = screen.getByTestId("theme-toggle");
    const svg = button.querySelector("svg");
    expect(svg).toBeInTheDocument();
    // Sun icon has a circle element
    expect(svg?.querySelector("circle")).toBeInTheDocument();
  });

  it("cycles to dark mode on click", async () => {
    const user = userEvent.setup();
    render(<ThemeToggle />);

    const button = screen.getByTestId("theme-toggle");

    // Default is system (light), first click goes to light, then dark
    // cycle: light -> dark -> system
    // But default is "system", so first click goes to "light" (next after system in cycle)
    // Wait — cycle is [light, dark, system]. system is index 2, next is index 0 = light
    await user.click(button);
    // Should now be "light" — still shows sun icon
    expect(button).toHaveAttribute("aria-label", "Light mode");

    await user.click(button);
    // Should now be "dark" — shows moon icon
    expect(button).toHaveAttribute("aria-label", "Dark mode");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("cycles back to system after dark", async () => {
    const user = userEvent.setup();
    render(<ThemeToggle />);

    const button = screen.getByTestId("theme-toggle");

    // system -> light -> dark -> system
    await user.click(button); // light
    await user.click(button); // dark
    await user.click(button); // system
    expect(button.getAttribute("aria-label")).toContain("System theme");
  });

  it("persists theme to localStorage", async () => {
    const user = userEvent.setup();
    render(<ThemeToggle />);

    const button = screen.getByTestId("theme-toggle");
    // system -> light
    await user.click(button);
    expect(localStorage.getItem("theme")).toBe("light");

    // light -> dark
    await user.click(button);
    expect(localStorage.getItem("theme")).toBe("dark");
  });

  it("applies custom className", () => {
    render(<ThemeToggle className="custom-class" />);
    const button = screen.getByTestId("theme-toggle");
    expect(button.className).toContain("custom-class");
  });

  // #865: the browser chrome (the `theme-color` meta, and `color-scheme` through the `.dark`
  // class) follows the in-app theme, not the OS.
  describe("browser chrome", () => {
    let meta: HTMLMetaElement;

    async function renderWith(stored: string): Promise<void> {
      localStorageStore["theme"] = stored;
      vi.resetModules();
      ({ ThemeToggle } = await import("@/components/ui/theme-toggle"));
      render(<ThemeToggle />);
    }

    beforeEach(() => {
      meta = document.createElement("meta");
      meta.name = "theme-color";
      meta.content = THEME_COLOR.light;
      document.head.appendChild(meta);
    });

    it("cycles system → light → dark → system with the meta following", async () => {
      systemDark = true;
      await renderWith("system");
      const user = userEvent.setup();
      const button = screen.getByTestId("theme-toggle");
      expect(meta.content).toBe(THEME_COLOR.dark);

      await user.click(button);
      expect(button).toHaveAttribute("aria-label", "Light mode");
      expect(document.documentElement.classList.contains("dark")).toBe(false);
      expect(meta.content).toBe(THEME_COLOR.light);

      await user.click(button);
      expect(button).toHaveAttribute("aria-label", "Dark mode");
      expect(document.documentElement.classList.contains("dark")).toBe(true);
      expect(meta.content).toBe(THEME_COLOR.dark);

      await user.click(button);
      expect(button).toHaveAttribute("aria-label", "System theme (dark)");
      expect(meta.content).toBe(THEME_COLOR.dark);
    });

    it("keeps a light in-app theme light under a dark OS", async () => {
      systemDark = true;
      await renderWith("light");
      expect(document.documentElement.classList.contains("dark")).toBe(false);
      expect(meta.content).toBe(THEME_COLOR.light);
    });

    it("keeps a dark in-app theme dark under a light OS", async () => {
      await renderWith("dark");
      expect(document.documentElement.classList.contains("dark")).toBe(true);
      expect(meta.content).toBe(THEME_COLOR.dark);
    });
  });

  // #482: under "system", the toggle's label and icon follow an OS change.
  describe("OS theme changes under system", () => {
    function isMoon(button: HTMLElement): boolean {
      return button.querySelector("svg circle") === null;
    }

    it("flips the label and icon when the OS turns dark and back", () => {
      render(<ThemeToggle />);
      const button = screen.getByTestId("theme-toggle");
      expect(button).toHaveAttribute("aria-label", "System theme (light)");
      expect(isMoon(button)).toBe(false);

      setOsDark(true);
      expect(button).toHaveAttribute("aria-label", "System theme (dark)");
      expect(isMoon(button)).toBe(true);
      expect(document.documentElement.classList.contains("dark")).toBe(true);

      setOsDark(false);
      expect(button).toHaveAttribute("aria-label", "System theme (light)");
      expect(isMoon(button)).toBe(false);
      expect(document.documentElement.classList.contains("dark")).toBe(false);
    });

    it("keeps an explicit theme's label when the OS changes", async () => {
      const user = userEvent.setup();
      render(<ThemeToggle />);
      const button = screen.getByTestId("theme-toggle");
      await user.click(button); // system -> light

      setOsDark(true);
      expect(button).toHaveAttribute("aria-label", "Light mode");
      expect(isMoon(button)).toBe(false);
    });

    it("hydrates the server HTML under a dark OS without an error, then shows dark", async () => {
      systemDark = true;
      vi.resetModules();
      ({ ThemeToggle } = await import("@/components/ui/theme-toggle"));

      const container = document.createElement("div");
      document.body.appendChild(container);
      // The Next.js server renders without a `window`.
      vi.stubGlobal("window", undefined);
      try {
        container.innerHTML = renderToString(<ThemeToggle />);
      } finally {
        vi.unstubAllGlobals();
      }
      const serverButton = container.querySelector('[data-testid="theme-toggle"]');
      expect(serverButton).toHaveAttribute("aria-label", "System theme (light)");

      const onRecoverableError = vi.fn();
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      let root: ReturnType<typeof hydrateRoot> | undefined;
      try {
        await act(async () => {
          root = hydrateRoot(container, <ThemeToggle />, { onRecoverableError });
        });

        // No hydration mismatch, and no "getServerSnapshot should be cached" warning.
        expect(onRecoverableError).not.toHaveBeenCalled();
        expect(consoleError).not.toHaveBeenCalled();
        const button = container.querySelector('[data-testid="theme-toggle"]');
        expect(button).toHaveAttribute("aria-label", "System theme (dark)");
        expect(document.documentElement.classList.contains("dark")).toBe(true);
      } finally {
        consoleError.mockRestore();
        act(() => root?.unmount());
        container.remove();
      }
    });
  });
});
