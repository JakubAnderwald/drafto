import React from "react";
import { Alert, type AlertButton } from "react-native";
import {
  DEFAULT_CONTENT_QUOTA_BYTES,
  DEFAULT_STORAGE_QUOTA_BYTES,
  PRIVACY_POLICY_URL,
  SUPPORT_URL,
  describeAccountDeletionFailure,
  formatContentUsage,
  formatStorageUsage,
  englishTranslator,
} from "@drafto/shared";

import { render, fireEvent, waitFor, act, setDeviceLanguages, within } from "../helpers/test-utils";
import { markLanguagePending, saveAccountLanguage } from "@/lib/save-language";
import SettingsScreen from "../../app/(tabs)/settings";

const mockSignOut = jest.fn();
const mockDeleteAccount = jest.fn();
jest.mock("@/providers/auth-provider", () => ({
  useAuth: () => ({
    user: { id: "user-1" },
    session: {},
    isApproved: true,
    isLoading: false,
    signOut: mockSignOut,
    deleteAccount: mockDeleteAccount,
  }),
}));

// SyncStatus reads the database provider; it is covered by its own test.
jest.mock("@/components/sync-status", () => ({
  SyncStatus: () => null,
}));

const mockSync = jest.fn();
jest.mock("@/providers/database-provider", () => ({
  useDatabase: () => ({ database: {}, sync: mockSync }),
}));

const mockCountUnsyncedChanges = jest.fn();
jest.mock("@/lib/data/unsynced-changes", () => ({
  countUnsyncedChanges: (...args: unknown[]) => mockCountUnsyncedChanges(...args),
}));

const mockFetchStorageUsage = jest.fn();
jest.mock("@/lib/data/storage-usage", () => ({
  fetchStorageUsage: () => mockFetchStorageUsage(),
}));

const mockFetchContentUsage = jest.fn();
jest.mock("@/lib/data/content-usage", () => ({
  fetchContentUsage: () => mockFetchContentUsage(),
}));

const mockUseNetworkStatus = jest.fn();
jest.mock("@/hooks/use-network-status", () => ({
  useNetworkStatus: () => mockUseNetworkStatus(),
}));

const mockHapticsWarning = jest.fn();
jest.mock("@/hooks/use-haptics", () => ({
  useHaptics: () => ({
    light: jest.fn(),
    medium: jest.fn(),
    heavy: jest.fn(),
    success: jest.fn(),
    warning: mockHapticsWarning,
    error: jest.fn(),
    selection: jest.fn(),
  }),
}));

jest.mock("expo-constants", () => ({
  __esModule: true,
  default: { expoConfig: { version: "1.7.0" }, platform: { ios: { buildNumber: "82" } } },
}));

const mockOpenExternalUrl = jest.fn();
jest.mock("@/lib/open-external-url", () => ({
  openExternalUrl: (url: string) => mockOpenExternalUrl(url),
}));

const OFFLINE_NOTE = "Deleting your account needs an internet connection.";

jest.mock("@/lib/save-language", () => ({
  markLanguagePending: jest.fn(),
  saveAccountLanguage: jest.fn().mockResolvedValue(undefined),
}));

describe("SettingsScreen", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignOut.mockResolvedValue(undefined);
    mockDeleteAccount.mockResolvedValue({ status: "network" });
    mockUseNetworkStatus.mockReturnValue({ isConnected: true, isInternetReachable: true });
    mockSync.mockResolvedValue({ uploaded: 0, failed: 0, storageFull: 0 });
    mockCountUnsyncedChanges.mockResolvedValue(0);
    mockFetchStorageUsage.mockResolvedValue(null);
    mockFetchContentUsage.mockResolvedValue(null);
    mockOpenExternalUrl.mockResolvedValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("renders the Delete account row in the Account section", () => {
    const { getByTestId, getByText, queryByText } = render(<SettingsScreen />);

    expect(getByText("Account")).toBeTruthy();
    expect(getByTestId("delete-account-row")).toBeEnabled();
    expect(getByText("Delete account")).toBeTruthy();
    expect(queryByText(OFFLINE_NOTE)).toBeNull();
  });

  describe("storage usage (issue #794)", () => {
    it("shows how much of the quota is used, with a bar", async () => {
      const usedBytes = Math.round(DEFAULT_STORAGE_QUOTA_BYTES / 4);
      mockFetchStorageUsage.mockResolvedValue({
        usedBytes,
        quotaBytes: DEFAULT_STORAGE_QUOTA_BYTES,
      });

      const { findByText, getByTestId } = render(<SettingsScreen />);

      expect(
        await findByText(formatStorageUsage(usedBytes, DEFAULT_STORAGE_QUOTA_BYTES)),
      ).toBeTruthy();
      expect(getByTestId("storage-usage-bar").props.accessibilityValue).toEqual({
        min: 0,
        max: 100,
        now: 25,
      });
    });

    it("caps the bar at full when usage is over the quota", async () => {
      mockFetchStorageUsage.mockResolvedValue({
        usedBytes: DEFAULT_STORAGE_QUOTA_BYTES * 2,
        quotaBytes: DEFAULT_STORAGE_QUOTA_BYTES,
      });

      const { findByTestId } = render(<SettingsScreen />);

      expect((await findByTestId("storage-usage-bar")).props.accessibilityValue.now).toBe(100);
    });

    it("shows usage without a bar for an unlimited account", async () => {
      mockFetchStorageUsage.mockResolvedValue({ usedBytes: 5 * 1024 * 1024, quotaBytes: null });

      const { findByText, queryByTestId } = render(<SettingsScreen />);

      expect(await findByText(formatStorageUsage(5 * 1024 * 1024, null))).toBeTruthy();
      expect(queryByTestId("storage-usage-bar")).toBeNull();
    });

    it("says quietly when usage can't be read", async () => {
      const { findByText, queryByTestId } = render(<SettingsScreen />);

      expect(await findByText("Storage usage is unavailable right now.")).toBeTruthy();
      expect(queryByTestId("storage-usage-bar")).toBeNull();
    });
  });

  describe("note content usage (ADR 0090)", () => {
    it("shows the notes line below the storage line", async () => {
      mockFetchStorageUsage.mockResolvedValue({
        usedBytes: 0,
        quotaBytes: DEFAULT_STORAGE_QUOTA_BYTES,
      });
      mockFetchContentUsage.mockResolvedValue({
        usedBytes: 1024 * 1024,
        quotaBytes: DEFAULT_CONTENT_QUOTA_BYTES,
      });

      const { findByText } = render(<SettingsScreen />);

      expect(
        await findByText(formatContentUsage(1024 * 1024, DEFAULT_CONTENT_QUOTA_BYTES)),
      ).toBeTruthy();
    });

    it("shows the notes line even when storage can't be read", async () => {
      mockFetchContentUsage.mockResolvedValue({
        usedBytes: DEFAULT_CONTENT_QUOTA_BYTES,
        quotaBytes: DEFAULT_CONTENT_QUOTA_BYTES,
      });

      const { findByTestId, getByText } = render(<SettingsScreen />);

      const line = await findByTestId("content-usage");
      expect(line).toHaveTextContent(
        formatContentUsage(DEFAULT_CONTENT_QUOTA_BYTES, DEFAULT_CONTENT_QUOTA_BYTES),
      );
      expect(getByText("Storage usage is unavailable right now.")).toBeTruthy();
    });

    it("shows no notes line when it can't be read", async () => {
      mockFetchStorageUsage.mockResolvedValue({
        usedBytes: 0,
        quotaBytes: DEFAULT_STORAGE_QUOTA_BYTES,
      });

      const { findByText, queryByTestId } = render(<SettingsScreen />);

      expect(await findByText(formatStorageUsage(0, DEFAULT_STORAGE_QUOTA_BYTES))).toBeTruthy();
      expect(queryByTestId("content-usage")).toBeNull();
    });
  });

  /** The buttons of the confirmation the screen raised. */
  function alertButtons(alert: jest.SpyInstance): AlertButton[] {
    return (alert.mock.calls[0][2] ?? []) as AlertButton[];
  }

  describe("sign-out confirmation (PrimeTestLab report 10668, S-02)", () => {
    it("asks before signing out when nothing is waiting to sync", async () => {
      const alert = jest.spyOn(Alert, "alert");
      const { getByLabelText } = render(<SettingsScreen />);

      fireEvent.press(getByLabelText("Sign out"));

      await waitFor(() => {
        expect(alert).toHaveBeenCalledTimes(1);
      });
      expect(alert.mock.calls[0][0]).toBe("Sign out?");
      expect(alert.mock.calls[0][1]).toBe(englishTranslator.t("common.signOutSynced"));
      const buttons = alertButtons(alert);
      expect(buttons.map((button) => button.text)).toEqual(["Cancel", "Sign out"]);
      expect(buttons[1].style).toBe("destructive");
      // One tap no longer signs out.
      expect(mockSignOut).not.toHaveBeenCalled();

      await act(async () => {
        buttons[1].onPress?.();
      });

      // Nothing to push, so the provider's own last flush is skipped too.
      expect(mockSignOut).toHaveBeenCalledWith({ skipFinalSync: true });
      expect(mockSync).not.toHaveBeenCalled();
      expect(mockDeleteAccount).not.toHaveBeenCalled();
    });

    it("keeps the account on Cancel and lets the user try again", async () => {
      const alert = jest.spyOn(Alert, "alert");
      const { getByLabelText, getByTestId } = render(<SettingsScreen />);

      fireEvent.press(getByLabelText("Sign out"));

      await waitFor(() => {
        expect(alert).toHaveBeenCalledTimes(1);
      });
      // Nothing reads as signing out while the user is still being asked.
      expect(getByLabelText("Sign out")).toBeEnabled();
      expect(getByTestId("delete-account-row")).toBeEnabled();

      await act(async () => {
        alertButtons(alert)[0].onPress?.();
      });

      expect(mockSignOut).not.toHaveBeenCalled();
      expect(getByLabelText("Sign out")).toBeEnabled();
      expect(getByTestId("delete-account-row")).toBeEnabled();
    });
  });

  describe("sign-out with unsynced changes", () => {
    it("syncs first, then confirms with the synced copy once everything is synced", async () => {
      mockCountUnsyncedChanges.mockResolvedValueOnce(3).mockResolvedValueOnce(0);
      const alert = jest.spyOn(Alert, "alert");
      const { getByLabelText } = render(<SettingsScreen />);

      fireEvent.press(getByLabelText("Sign out"));

      await waitFor(() => {
        expect(alert).toHaveBeenCalledTimes(1);
      });
      expect(mockSync).toHaveBeenCalledTimes(1);
      expect(alert.mock.calls[0][1]).toBe(englishTranslator.t("common.signOutSynced"));

      await act(async () => {
        alertButtons(alert)[1].onPress?.();
      });
      expect(mockSignOut).toHaveBeenCalledTimes(1);
    });

    it("warns how many changes would be lost and keeps the account on Cancel", async () => {
      // The App Review recording (2:59) signed out with 3 pending changes and lost them silently.
      mockCountUnsyncedChanges.mockResolvedValue(3);
      const alert = jest.spyOn(Alert, "alert");
      const { getByLabelText } = render(<SettingsScreen />);

      fireEvent.press(getByLabelText("Sign out"));

      await waitFor(() => {
        expect(alert).toHaveBeenCalledTimes(1);
      });
      expect(mockSync).toHaveBeenCalledTimes(1);
      expect(alert.mock.calls[0][1]).toBe("3 changes haven't synced and will be lost.");
      const buttons = alertButtons(alert);
      expect(buttons.map((button) => button.text)).toEqual(["Cancel", "Sign out anyway"]);
      expect(buttons[1].style).toBe("destructive");

      await act(async () => {
        buttons[0].onPress?.();
      });

      expect(mockSignOut).not.toHaveBeenCalled();
      // The button comes back for another try.
      expect(getByLabelText("Sign out")).toBeEnabled();
    });

    it("signs out on Sign out anyway", async () => {
      mockCountUnsyncedChanges.mockResolvedValue(1);
      const alert = jest.spyOn(Alert, "alert");
      const { getByLabelText } = render(<SettingsScreen />);

      fireEvent.press(getByLabelText("Sign out"));

      await waitFor(() => {
        expect(alert).toHaveBeenCalledTimes(1);
      });
      expect(alert.mock.calls[0][1]).toBe("1 change hasn't synced and will be lost.");

      await act(async () => {
        alertButtons(alert)[1].onPress?.();
      });

      // The sync has just failed, so the provider does not try again for another 10 s.
      expect(mockSignOut).toHaveBeenCalledWith({ skipFinalSync: true });
    });

    it("shows progress and ignores further presses while it works", async () => {
      let finishSync: () => void = () => {};
      mockSync.mockReturnValue(
        new Promise<void>((resolve) => {
          finishSync = resolve;
        }),
      );
      mockCountUnsyncedChanges.mockResolvedValueOnce(2).mockResolvedValueOnce(0);
      jest
        .spyOn(Alert, "alert")
        .mockImplementation((_title, _message, buttons) => buttons?.[1]?.onPress?.());
      const { getByLabelText, getByTestId, queryByText } = render(<SettingsScreen />);

      fireEvent.press(getByLabelText("Sign out"));

      await waitFor(() => {
        expect(mockSync).toHaveBeenCalledTimes(1);
      });
      expect(getByLabelText("Sign out")).toBeDisabled();
      // A deletion cannot start while the device is being signed out and wiped, and the
      // offline note does not claim a connection problem.
      expect(getByTestId("delete-account-row")).toBeDisabled();
      expect(queryByText(OFFLINE_NOTE)).toBeNull();
      fireEvent.press(getByLabelText("Sign out"));

      await act(async () => {
        finishSync();
      });

      await waitFor(() => {
        expect(mockSignOut).toHaveBeenCalledTimes(1);
      });
      expect(mockSync).toHaveBeenCalledTimes(1);
    });

    it("warns generically, then still signs out, when the pending count cannot be read", async () => {
      jest.spyOn(console, "error").mockImplementation(() => {});
      mockCountUnsyncedChanges.mockRejectedValue(new Error("SQLite busy"));
      const alert = jest.spyOn(Alert, "alert");
      const { getByLabelText } = render(<SettingsScreen />);

      fireEvent.press(getByLabelText("Sign out"));

      await waitFor(() => {
        expect(alert).toHaveBeenCalledTimes(1);
      });
      expect(alert.mock.calls[0][1]).toBe(englishTranslator.t("common.signOutUnknown"));
      expect(alertButtons(alert).map((button) => button.text)).toEqual(["Cancel", "Sign out"]);

      await act(async () => {
        alertButtons(alert)[1].onPress?.();
      });
      // With the provider's own last flush, as before.
      expect(mockSignOut).toHaveBeenCalledWith();
    });
  });

  it("disables the row and explains why while offline", () => {
    mockUseNetworkStatus.mockReturnValue({ isConnected: false, isInternetReachable: false });

    const { getByTestId, getByText, queryByText } = render(<SettingsScreen />);

    expect(getByTestId("delete-account-row")).toBeDisabled();
    expect(getByText(OFFLINE_NOTE)).toBeTruthy();

    fireEvent.press(getByTestId("delete-account-row"));
    expect(queryByText("Delete account?")).toBeNull();
  });

  it("disables the row when connected but the internet is known to be unreachable", () => {
    mockUseNetworkStatus.mockReturnValue({ isConnected: true, isInternetReachable: false });

    const { getByTestId, getByText } = render(<SettingsScreen />);

    expect(getByTestId("delete-account-row")).toBeDisabled();
    expect(getByText(OFFLINE_NOTE)).toBeTruthy();
  });

  it("keeps the row enabled while internet reachability is still unknown", () => {
    mockUseNetworkStatus.mockReturnValue({ isConnected: true, isInternetReachable: null });

    const { getByTestId, queryByText } = render(<SettingsScreen />);

    expect(getByTestId("delete-account-row")).toBeEnabled();
    expect(queryByText(OFFLINE_NOTE)).toBeNull();
  });

  it("opens the confirmation dialog when the row is pressed", () => {
    const { getByTestId, getByText, queryByText } = render(<SettingsScreen />);

    expect(queryByText("Delete account?")).toBeNull();

    fireEvent.press(getByTestId("delete-account-row"));

    expect(getByText("Delete account?")).toBeTruthy();
    expect(getByText("Type DELETE to confirm")).toBeTruthy();
    expect(mockHapticsWarning).toHaveBeenCalled();
  });

  it("closes the dialog on cancel without deleting anything", () => {
    const { getByTestId, queryByText } = render(<SettingsScreen />);

    fireEvent.press(getByTestId("delete-account-row"));
    fireEvent.press(getByTestId("delete-account-cancel"));

    expect(queryByText("Delete account?")).toBeNull();
    expect(mockDeleteAccount).not.toHaveBeenCalled();
    expect(getByTestId("delete-account-row")).toBeTruthy();
  });

  it("calls deleteAccount from the auth provider once DELETE is confirmed", async () => {
    const { getByTestId, findByText } = render(<SettingsScreen />);

    fireEvent.press(getByTestId("delete-account-row"));
    fireEvent.changeText(getByTestId("delete-account-input"), "DELETE");
    fireEvent.press(getByTestId("delete-account-confirm"));

    await waitFor(() => {
      expect(mockDeleteAccount).toHaveBeenCalledTimes(1);
    });
    expect(await findByText(describeAccountDeletionFailure({ status: "network" }))).toBeTruthy();
    expect(mockSignOut).not.toHaveBeenCalled();
  });

  describe("theme options (QA report 10668, M-04)", () => {
    it("gives each theme option a stable testID for E2E", () => {
      const { getByTestId } = render(<SettingsScreen />);

      expect(getByTestId("theme-option-system").props.accessibilityLabel).toBe("System theme");
      expect(getByTestId("theme-option-light").props.accessibilityLabel).toBe("Light theme");
      expect(getByTestId("theme-option-dark").props.accessibilityLabel).toBe("Dark theme");
    });

    it("marks the pressed theme option as selected", () => {
      const { getByTestId } = render(<SettingsScreen />);

      fireEvent.press(getByTestId("theme-option-dark"));

      expect(getByTestId("theme-option-dark").props.accessibilityState).toEqual({
        selected: true,
      });
      expect(getByTestId("theme-option-system").props.accessibilityState).toEqual({
        selected: false,
      });
    });
  });
  describe("About section (PrimeTestLab 11035 S-01)", () => {
    it("PrimeTestLab 11035 S-01: shows the app version with its build number", () => {
      const { getByText, getByTestId } = render(<SettingsScreen />);

      expect(getByText("About")).toBeTruthy();
      expect(getByText("1.7.0 (82)")).toBeTruthy();
      expect(getByTestId("about-version").props.accessibilityLabel).toBe("Version 1.7.0 (82)");
    });

    it("PrimeTestLab 11035 S-01: opens the privacy policy on drafto.eu", async () => {
      const { getByTestId } = render(<SettingsScreen />);

      expect(getByTestId("about-privacy").props.accessibilityRole).toBe("link");
      fireEvent.press(getByTestId("about-privacy"));

      await waitFor(() => {
        expect(mockOpenExternalUrl).toHaveBeenCalledWith(PRIVACY_POLICY_URL);
      });
    });

    it("PrimeTestLab 11035 S-01: opens the support page on drafto.eu", async () => {
      const { getByTestId } = render(<SettingsScreen />);

      fireEvent.press(getByTestId("about-support"));

      await waitFor(() => {
        expect(mockOpenExternalUrl).toHaveBeenCalledWith(SUPPORT_URL);
      });
    });

    it("PrimeTestLab 11035 S-01: tells the user when the page can't be opened", async () => {
      mockOpenExternalUrl.mockResolvedValue(false);
      const alert = jest.spyOn(Alert, "alert");
      const { getByTestId } = render(<SettingsScreen />);

      fireEvent.press(getByTestId("about-support"));

      await waitFor(() => {
        expect(alert).toHaveBeenCalledWith(
          "Couldn't open the page",
          `Open ${SUPPORT_URL} in your browser.`,
        );
      });
    });
  });
});

describe("SettingsScreen language", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseNetworkStatus.mockReturnValue({ isConnected: false, isInternetReachable: false });
    mockFetchStorageUsage.mockResolvedValue(null);
    mockFetchContentUsage.mockResolvedValue(null);
    mockOpenExternalUrl.mockResolvedValue(true);
  });

  it("shows each language with its flag", () => {
    const { getByTestId } = render(<SettingsScreen />);
    expect(within(getByTestId("language-option-en")).getByTestId("flag-en")).toBeTruthy();
    expect(within(getByTestId("language-option-pl")).getByTestId("flag-pl")).toBeTruthy();
  });

  it("applies a choice at once, offline too, and saves it on the account", async () => {
    const { getByTestId, getByText, queryByText } = render(<SettingsScreen />);
    expect(getByTestId("language-option-system")).toBeSelected();

    fireEvent.press(getByTestId("language-option-pl"));
    await act(async () => {});

    expect(getByText("Wygląd")).toBeTruthy();
    expect(getByText("Usuń konto")).toBeTruthy();
    expect(queryByText("Appearance")).toBeNull();
    expect(getByTestId("language-option-pl")).toBeSelected();
    expect(markLanguagePending).toHaveBeenCalledWith("user-1", "pl");
    expect(saveAccountLanguage).toHaveBeenCalledWith("user-1", "pl");
  });

  it("saves the device's language for the system choice", async () => {
    setDeviceLanguages("pl-PL");
    try {
      const { getByTestId } = render(<SettingsScreen />);
      fireEvent.press(getByTestId("language-option-system"));
      await act(async () => {});
      expect(markLanguagePending).toHaveBeenCalledWith("user-1", "pl");
    } finally {
      setDeviceLanguages("en-US");
    }
  });

  it("opens the Polish public pages in Polish", async () => {
    const { getByTestId } = render(<SettingsScreen />);
    fireEvent.press(getByTestId("language-option-pl"));
    fireEvent.press(getByTestId("about-privacy"));
    fireEvent.press(getByTestId("about-support"));
    await act(async () => {});
    expect(mockOpenExternalUrl.mock.calls).toEqual([
      ["https://drafto.eu/pl/polityka-prywatnosci"],
      ["https://drafto.eu/pl/pomoc"],
    ]);
  });
});
