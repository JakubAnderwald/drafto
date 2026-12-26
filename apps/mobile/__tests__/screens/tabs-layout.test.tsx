import React from "react";

import { Platform } from "react-native";

import { render, setDeviceLanguages } from "../helpers/test-utils";

const mockTabsProps = jest.fn();
const mockScreen = jest.fn();
jest.mock("expo-router", () => ({
  useRouter: () => ({ push: jest.fn() }),
  Tabs: Object.assign(
    (props: { children: React.ReactNode }) => {
      mockTabsProps(props);
      return props.children;
    },
    {
      Screen: (props: unknown) => {
        mockScreen(props);
        return null;
      },
    },
  ),
}));

import TabsLayout from "../../app/(tabs)/_layout";
import { offlineScreenLayout } from "@/components/navigation/offline-screen-layout";

describe("TabsLayout", () => {
  it("draws each tab's offline banner below its header, clear of the search button", () => {
    render(<TabsLayout />);

    expect(mockTabsProps).toHaveBeenCalledWith(
      expect.objectContaining({ screenLayout: offlineScreenLayout }),
    );
  });

  describe("screen reader labels", () => {
    const labels = () =>
      mockScreen.mock.calls.map(([{ options }]) => options.tabBarAccessibilityLabel);

    beforeEach(() => mockScreen.mockClear());
    afterEach(() => {
      setDeviceLanguages("en-US");
      jest.restoreAllMocks();
    });

    it("name each tab and its place on iOS, in the app's language", () => {
      jest.replaceProperty(Platform, "OS", "ios");
      const { unmount } = render(<TabsLayout />);
      // The Maestro flows tap these labels.
      expect(labels()).toEqual([
        "Notebooks, tab, 1 of 3",
        "Trash, tab, 2 of 3",
        "Settings, tab, 3 of 3",
      ]);
      unmount();

      mockScreen.mockClear();
      setDeviceLanguages("pl-PL");
      render(<TabsLayout />);
      expect(labels()).toEqual([
        "Notatniki, karta, 1 z 3",
        "Kosz, karta, 2 z 3",
        "Ustawienia, karta, 3 z 3",
      ]);
    });

    it("are left to the title on Android", () => {
      jest.replaceProperty(Platform, "OS", "android");
      render(<TabsLayout />);
      expect(labels()).toEqual([undefined, undefined, undefined]);
    });
  });
});
