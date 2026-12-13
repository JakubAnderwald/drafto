import React from "react";
import { FlatList, StyleSheet } from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaFrame, useSafeAreaInsets } from "react-native-safe-area-context";

import { render, fireEvent } from "../helpers/test-utils";
import SearchScreen from "../../app/search";
import { useSearch } from "@/hooks/use-search";
import { layout, spacing } from "@/theme/tokens";

jest.mock("@/hooks/use-search", () => ({ useSearch: jest.fn() }));

const mockedInsets = jest.mocked(useSafeAreaInsets);

describe("SearchScreen", () => {
  const push = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(useRouter).mockReturnValue({ push } as unknown as ReturnType<typeof useRouter>);
    jest.mocked(useSearch).mockReturnValue({
      results: [{ id: "note-1", title: "Packing", isTrashed: false }],
      loading: false,
    } as unknown as ReturnType<typeof useSearch>);
    mockedInsets.mockReturnValue({ top: 0, bottom: 0, left: 0, right: 0 });
  });

  it("opens the note for a result", () => {
    const { getByText } = render(<SearchScreen />);

    fireEvent.press(getByText("Packing"));

    expect(push).toHaveBeenCalledWith("/notes/note-1");
  });

  it("opens a result on the first tap while the keyboard is still up", () => {
    const { UNSAFE_getByType } = render(<SearchScreen />);

    // With the default ("never") the first tap only dismissed the keyboard.
    expect(UNSAFE_getByType(FlatList).props.keyboardShouldPersistTaps).toBe("handled");
  });

  it("pads the last result clear of the home indicator or nav bar", () => {
    mockedInsets.mockReturnValue({ top: 47, bottom: 34, left: 0, right: 0 });

    const { UNSAFE_getByType } = render(<SearchScreen />);

    const content = StyleSheet.flatten(UNSAFE_getByType(FlatList).props.contentContainerStyle);
    expect(content.paddingBottom).toBe(spacing.sm + 34);
  });

  describe("wide window (iPad, iPhone Duo unfolded; ADR-0119)", () => {
    const mockedFrame = jest.mocked(useSafeAreaFrame);
    const setWidth = (width: number) =>
      mockedFrame.mockReturnValue({ x: 0, y: 0, width, height: 900 });

    afterEach(() => {
      mockedFrame.mockImplementation(() => ({ x: 0, y: 0, width: 390, height: 844 }));
    });

    it("centres the results in a readable column, still clear of the home indicator", () => {
      setWidth(951);
      mockedInsets.mockReturnValue({ top: 0, bottom: 21, left: 0, right: 0 });
      const { UNSAFE_getByType } = render(<SearchScreen />);

      const content = StyleSheet.flatten(UNSAFE_getByType(FlatList).props.contentContainerStyle);
      expect(content).toEqual(
        expect.objectContaining({
          maxWidth: layout.readableMaxWidth,
          alignSelf: "center",
          paddingBottom: spacing.sm + 21,
        }),
      );
    });

    it("keeps the results full width on a phone", () => {
      setWidth(440);
      const { UNSAFE_getByType } = render(<SearchScreen />);

      const content = StyleSheet.flatten(UNSAFE_getByType(FlatList).props.contentContainerStyle);
      expect(content.maxWidth).toBeUndefined();
    });
  });
});
