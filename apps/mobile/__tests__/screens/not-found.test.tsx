import React from "react";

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

  it("is in Polish on a Polish device", () => {
    setDeviceLanguages("pl-PL");
    const { getByText } = render(<NotFoundScreen />);
    expect(getByText("Nie znaleziono strony")).toBeTruthy();
    expect(getByText("Ten link nie prowadzi do niczego w Drafto")).toBeTruthy();
    expect(getByText("Wróć do notatników")).toBeTruthy();
  });
});
