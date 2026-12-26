import React from "react";

import { StyleSheet } from "react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";

import { fireEvent, render, setDeviceLanguages } from "../helpers/test-utils";
import NotFoundScreen from "../../app/+not-found";

const mockDismissTo = jest.fn();
jest.mock("expo-router", () => ({ useRouter: () => ({ dismissTo: mockDismissTo }) }));

describe("NotFoundScreen", () => {
  beforeEach(() => mockDismissTo.mockClear());
  afterEach(() => setDeviceLanguages("en-US"));

  it("says the link leads nowhere and offers the way back", () => {
    const { getByText } = render(<NotFoundScreen />);
    expect(getByText("Page not found")).toBeTruthy();

    fireEvent.press(getByText("Back to notebooks"));
    expect(mockDismissTo).toHaveBeenCalledWith("/(tabs)");
  });

  it("keeps the button above Android's navigation buttons", () => {
    const marginWith = (bottom: number) => {
      const { getByTestId, unmount } = render(
        <SafeAreaInsetsContext.Provider value={{ top: 0, right: 0, bottom, left: 0 }}>
          <NotFoundScreen />
        </SafeAreaInsetsContext.Provider>,
      );
      const { marginBottom } = StyleSheet.flatten(getByTestId("not-found-home").props.style);
      unmount();
      return marginBottom;
    };
    expect(marginWith(48) - marginWith(0)).toBe(48);
  });

  it("is in Polish on a Polish device", () => {
    setDeviceLanguages("pl-PL");
    const { getByText } = render(<NotFoundScreen />);
    expect(getByText("Nie znaleziono strony")).toBeTruthy();
    expect(getByText("Ten link nie prowadzi do niczego w Drafto")).toBeTruthy();
    expect(getByText("Wróć do notatników")).toBeTruthy();
  });
});
