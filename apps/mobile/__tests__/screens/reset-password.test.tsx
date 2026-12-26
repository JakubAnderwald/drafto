import React from "react";
import { KeyboardAvoidingView } from "react-native";
import { useRouter } from "expo-router";

import { render, fireEvent, waitFor } from "../helpers/test-utils";
import ResetPasswordScreen from "../../app/(auth)/reset-password";
import { OfflineBannerHeightContext } from "@/hooks/use-offline-banner-height";

const mockUpdateUser = jest.fn();
jest.mock("@/lib/supabase", () => ({
  supabase: {
    auth: {
      updateUser: (...args: unknown[]) => mockUpdateUser(...args),
    },
  },
}));

const mockUseNetworkStatus = jest.fn();
jest.mock("@/hooks/use-network-status", () => ({
  useNetworkStatus: () => mockUseNetworkStatus(),
}));

const mockUseAuth = jest.fn();
jest.mock("@/providers/auth-provider", () => ({
  useAuth: () => mockUseAuth(),
}));

const mockEndRecovery = jest.fn();
const mockSignOut = jest.fn();
const mockDismissTo = jest.fn();

const RECOVERY_SESSION = { user: { id: "user-123" } };

function authState(overrides: Record<string, unknown> = {}) {
  return {
    session: RECOVERY_SESSION,
    isRecovering: true,
    recoveryError: null,
    endRecovery: mockEndRecovery,
    signOut: mockSignOut,
    ...overrides,
  };
}

describe("ResetPasswordScreen", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUpdateUser.mockResolvedValue({ error: null });
    mockSignOut.mockResolvedValue(undefined);
    mockUseNetworkStatus.mockReturnValue({ isConnected: true, isInternetReachable: true });
    mockUseAuth.mockReturnValue(authState());
    (useRouter as jest.Mock).mockReturnValue({
      dismissTo: mockDismissTo,
      replace: jest.fn(),
      push: jest.fn(),
      back: jest.fn(),
    });
  });

  it("renders both password fields for a recovery session", () => {
    const { getByText, getByTestId } = render(<ResetPasswordScreen />);

    expect(getByText("Reset Password")).toBeTruthy();
    expect(getByTestId("new-password-input")).toBeTruthy();
    expect(getByTestId("confirm-password-input")).toBeTruthy();
    expect(getByText("Reset password")).toBeTruthy();
  });

  it("offsets its keyboard avoidance by the offline banner above it", () => {
    const { UNSAFE_getByType } = render(
      <OfflineBannerHeightContext.Provider value={52}>
        <ResetPasswordScreen />
      </OfflineBannerHeightContext.Provider>,
    );

    expect(UNSAFE_getByType(KeyboardAvoidingView).props.keyboardVerticalOffset).toBe(52);
  });

  it("rejects mismatched passwords before calling Supabase", () => {
    const { getByText, getByTestId } = render(<ResetPasswordScreen />);

    fireEvent.changeText(getByTestId("new-password-input"), "newpassword123");
    fireEvent.changeText(getByTestId("confirm-password-input"), "different123");
    fireEvent.press(getByText("Reset password"));

    expect(getByText("Passwords do not match.")).toBeTruthy();
    expect(mockUpdateUser).not.toHaveBeenCalled();
  });

  it("enforces the same 6-character minimum as web", () => {
    const { getByText, getByTestId } = render(<ResetPasswordScreen />);

    fireEvent.changeText(getByTestId("new-password-input"), "short");
    fireEvent.changeText(getByTestId("confirm-password-input"), "short");
    fireEvent.press(getByText("Reset password"));

    expect(getByText("Password must be at least 6 characters.")).toBeTruthy();
    expect(mockUpdateUser).not.toHaveBeenCalled();
  });

  it("updates the password and leaves recovery mode on success", async () => {
    const { getByText, getByTestId } = render(<ResetPasswordScreen />);

    fireEvent.changeText(getByTestId("new-password-input"), "newpassword123");
    fireEvent.changeText(getByTestId("confirm-password-input"), "newpassword123");
    fireEvent.press(getByText("Reset password"));

    await waitFor(() => {
      expect(mockUpdateUser).toHaveBeenCalledWith({ password: "newpassword123" });
    });
    // The session is kept — the route guard takes the user onward, matching web.
    expect(mockEndRecovery).toHaveBeenCalled();
    expect(mockSignOut).not.toHaveBeenCalled();
  });

  it("keeps the user on the screen when Supabase rejects the new password", async () => {
    mockUpdateUser.mockResolvedValue({ error: { message: "New password should be different" } });

    const { getByText, getByTestId } = render(<ResetPasswordScreen />);

    fireEvent.changeText(getByTestId("new-password-input"), "newpassword123");
    fireEvent.changeText(getByTestId("confirm-password-input"), "newpassword123");
    fireEvent.press(getByText("Reset password"));

    await waitFor(() => {
      expect(getByText("New password should be different")).toBeTruthy();
    });
    expect(mockEndRecovery).not.toHaveBeenCalled();
  });

  it("offers a retry rather than a hard failure when offline", async () => {
    mockUseNetworkStatus.mockReturnValue({ isConnected: false, isInternetReachable: false });

    const { getByText, getByTestId } = render(<ResetPasswordScreen />);

    fireEvent.changeText(getByTestId("new-password-input"), "newpassword123");
    fireEvent.changeText(getByTestId("confirm-password-input"), "newpassword123");
    fireEvent.press(getByText("Reset password"));

    await waitFor(() => {
      expect(getByText("Try again")).toBeTruthy();
    });
    expect(mockUpdateUser).not.toHaveBeenCalled();
  });

  it("shows the friendly message for an invalid or expired link", () => {
    mockUseAuth.mockReturnValue(
      authState({
        session: null,
        recoveryError: {
          key: "native.auth.resetLinkInvalid",
          detail: "Email link is invalid or has expired",
        },
      }),
    );

    const { getByText, queryByTestId } = render(<ResetPasswordScreen />);

    expect(getByText("Reset Link Problem")).toBeTruthy();
    expect(getByText("Email link is invalid or has expired")).toBeTruthy();
    expect(queryByTestId("new-password-input")).toBeNull();
  });

  it("sends a signed-out visitor back to login after a failed link", () => {
    mockUseAuth.mockReturnValue(
      authState({
        session: null,
        recoveryError: {
          key: "native.auth.resetLinkInvalid",
          detail: "Email link is invalid or has expired",
        },
      }),
    );

    const { getByText, getByTestId } = render(<ResetPasswordScreen />);

    expect(getByText("Back to login")).toBeTruthy();
    fireEvent.press(getByTestId("reset-password-dismiss"));

    expect(mockEndRecovery).toHaveBeenCalled();
    expect(mockDismissTo).toHaveBeenCalledWith("/(auth)/login");
    expect(mockSignOut).not.toHaveBeenCalled();
  });

  it("does not sign out an already-logged-in user who opened a stale link", () => {
    // The failed link never replaced the session, so there is nothing orphaned
    // to clean up — dismissing must leave the working session intact.
    mockUseAuth.mockReturnValue(
      authState({
        recoveryError: {
          key: "native.auth.resetLinkInvalid",
          detail: "Email link is invalid or has expired",
        },
      }),
    );

    const { getByText, getByTestId } = render(<ResetPasswordScreen />);

    expect(getByText("Continue")).toBeTruthy();
    fireEvent.press(getByTestId("reset-password-dismiss"));

    expect(mockEndRecovery).toHaveBeenCalled();
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(mockDismissTo).not.toHaveBeenCalled();
  });

  it("waits while the recovery session is still being established", () => {
    mockUseAuth.mockReturnValue(authState({ session: null }));

    const { getByText, queryByTestId } = render(<ResetPasswordScreen />);

    expect(getByText("Verifying your reset link…")).toBeTruthy();
    expect(queryByTestId("new-password-input")).toBeNull();
  });

  it("explains the dead end when opened without any recovery in flight", () => {
    mockUseAuth.mockReturnValue(authState({ session: null, isRecovering: false }));

    const { getByText, queryByTestId } = render(<ResetPasswordScreen />);

    expect(
      getByText(
        "This password reset link is invalid or has expired. Request a new one from the login screen.",
      ),
    ).toBeTruthy();
    expect(queryByTestId("new-password-input")).toBeNull();
  });

  it("signs out when backing out, so no orphaned recovery session is left behind", async () => {
    const { getByTestId } = render(<ResetPasswordScreen />);

    fireEvent.press(getByTestId("reset-password-back-to-login"));

    await waitFor(() => {
      expect(mockSignOut).toHaveBeenCalled();
    });
    expect(mockEndRecovery).toHaveBeenCalled();
    expect(mockDismissTo).toHaveBeenCalledWith("/(auth)/login");
  });

  it("stays in recovery when sign-out fails, so the live session is not handed to the app", async () => {
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    mockSignOut.mockRejectedValue(new Error("Network request failed"));

    const { getByTestId, findByText } = render(<ResetPasswordScreen />);

    fireEvent.press(getByTestId("reset-password-back-to-login"));

    expect(
      await findByText("Couldn't sign out. Check your connection and try again."),
    ).toBeTruthy();
    expect(mockEndRecovery).not.toHaveBeenCalled();
    expect(mockDismissTo).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("does not call signOut when backing out without a session", async () => {
    mockUseAuth.mockReturnValue(authState({ session: null, isRecovering: false }));

    const { getByTestId } = render(<ResetPasswordScreen />);

    fireEvent.press(getByTestId("reset-password-back-to-login"));

    await waitFor(() => {
      expect(mockDismissTo).toHaveBeenCalledWith("/(auth)/login");
    });
    expect(mockSignOut).not.toHaveBeenCalled();
  });
  it("shows a sign-out state rather than the verifying spinner while backing out", async () => {
    // signOut flushes pending changes and wipes the local database, so it can run
    // for seconds. A hanging signOut pins the screen in that window: it must name
    // what it is doing rather than sit on the form or flash the recovery spinner.
    mockSignOut.mockReturnValue(new Promise(() => {}));

    const { getByTestId, getByText, queryByText } = render(<ResetPasswordScreen />);

    fireEvent.press(getByTestId("reset-password-back-to-login"));

    await waitFor(() => {
      expect(getByText("Signing out\u2026")).toBeTruthy();
    });
    expect(queryByText("Verifying your reset link\u2026")).toBeNull();
    expect(queryByText("Reset Password")).toBeNull();
  });

  it("clears the sign-out state once backing out completes", async () => {
    const { getByTestId, queryByText } = render(<ResetPasswordScreen />);

    fireEvent.press(getByTestId("reset-password-back-to-login"));

    await waitFor(() => {
      expect(mockDismissTo).toHaveBeenCalledWith("/(auth)/login");
    });
    expect(queryByText("Signing out\u2026")).toBeNull();
  });

  it("gives each password field its own show/hide toggle", () => {
    const { getByTestId } = render(<ResetPasswordScreen />);

    const newField = () => getByTestId("new-password-input");
    const confirmField = () => getByTestId("confirm-password-input");
    expect(newField().props.secureTextEntry).toBe(true);
    expect(confirmField().props.secureTextEntry).toBe(true);

    fireEvent.press(getByTestId("new-password-input-toggle"));
    expect(newField().props.secureTextEntry).toBe(false);
    expect(confirmField().props.secureTextEntry).toBe(true);

    fireEvent.press(getByTestId("confirm-password-input-toggle"));
    expect(confirmField().props.secureTextEntry).toBe(false);
    expect(newField().props.autoComplete).toBe("new-password");
    expect(confirmField().props.autoComplete).toBe("new-password");
  });
});
