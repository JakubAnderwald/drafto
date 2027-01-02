import { renderHook } from "@testing-library/react-native";

import { useAccountLanguageSync } from "@/hooks/use-save-language";
import { saveAccountLanguage } from "@/lib/save-language";

const mockAuth: { user: { id: string } | null; isRecovering: boolean } = {
  user: null,
  isRecovering: false,
};
const mockNetwork: { isConnected: boolean; isInternetReachable: boolean | null } = {
  isConnected: true,
  isInternetReachable: true,
};
jest.mock("@/providers/auth-provider", () => ({ useAuth: () => mockAuth }));
jest.mock("@/hooks/use-network-status", () => ({ useNetworkStatus: () => ({ ...mockNetwork }) }));
jest.mock("@/lib/save-language", () => ({
  markLanguagePending: jest.fn(),
  saveAccountLanguage: jest.fn().mockResolvedValue(undefined),
}));

describe("useAccountLanguageSync", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(mockAuth, { user: { id: "u1" }, isRecovering: false });
    Object.assign(mockNetwork, { isConnected: true, isInternetReachable: true });
  });

  it("saves at launch, and again when the connection returns", () => {
    const { rerender } = renderHook(() => useAccountLanguageSync());
    expect(jest.mocked(saveAccountLanguage).mock.calls).toEqual([["u1", "en"]]);

    mockNetwork.isInternetReachable = false;
    rerender({});
    expect(saveAccountLanguage).toHaveBeenCalledTimes(1);

    mockNetwork.isInternetReachable = true;
    rerender({});
    expect(saveAccountLanguage).toHaveBeenCalledTimes(2);
  });

  it("does nothing signed out, or with the session of a password reset link", () => {
    mockAuth.isRecovering = true;
    const { rerender } = renderHook(() => useAccountLanguageSync());
    Object.assign(mockAuth, { user: null, isRecovering: false });
    rerender({});
    expect(saveAccountLanguage).not.toHaveBeenCalled();
  });
});
