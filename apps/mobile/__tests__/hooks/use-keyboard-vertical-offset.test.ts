import { renderHook, act } from "@testing-library/react-native";
import { Platform, type LayoutChangeEvent } from "react-native";
import { useSafeAreaFrame } from "react-native-safe-area-context";

import { useKeyboardVerticalOffset } from "@/hooks/use-keyboard-vertical-offset";

const HEADER_HEIGHT = 116;
/** The window height the safe-area frame mock reports (jest.setup.js). */
const WINDOW_HEIGHT = 844;
const mockedFrame = jest.mocked(useSafeAreaFrame);

function layoutWithHeight(height: number): LayoutChangeEvent {
  return { nativeEvent: { layout: { x: 0, y: 0, width: 402, height } } } as LayoutChangeEvent;
}

describe("useKeyboardVerticalOffset", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    mockedFrame.mockImplementation(() => ({ x: 0, y: 0, width: 390, height: WINDOW_HEIGHT }));
  });

  it("uses the header height until the view has laid out", () => {
    jest.replaceProperty(Platform, "OS", "ios");
    const { result } = renderHook(() => useKeyboardVerticalOffset(HEADER_HEIGHT));

    expect(result.current.offset).toBe(HEADER_HEIGHT);
  });

  it("on a pushed screen works out to the header height", () => {
    jest.replaceProperty(Platform, "OS", "ios");
    const { result } = renderHook(() => useKeyboardVerticalOffset(HEADER_HEIGHT));

    act(() => result.current.onLayout(layoutWithHeight(WINDOW_HEIGHT - HEADER_HEIGHT)));

    expect(result.current.offset).toBe(HEADER_HEIGHT);
  });

  it("in an iOS sheet includes how far down the sheet starts", () => {
    jest.replaceProperty(Platform, "OS", "ios");
    const { result } = renderHook(() => useKeyboardVerticalOffset(HEADER_HEIGHT));

    // On the iOS 27 simulator (874 pt window) the sheet's editor was 732 pt tall,
    // so it started 142 pt down: the sheet's offset plus its header.
    act(() => result.current.onLayout(layoutWithHeight(WINDOW_HEIGHT - 142)));

    expect(result.current.offset).toBe(142);
  });

  it("follows the window when an iPhone Duo folds (ADR-0119)", () => {
    jest.replaceProperty(Platform, "OS", "ios");
    // Unfolded: the inner display's 951 pt window.
    mockedFrame.mockReturnValue({ x: 0, y: 0, width: 669, height: 951 });
    const { result, rerender } = renderHook(() => useKeyboardVerticalOffset(HEADER_HEIGHT));
    act(() => result.current.onLayout(layoutWithHeight(951 - HEADER_HEIGHT)));
    expect(result.current.offset).toBe(HEADER_HEIGHT);

    // Folded: the outer display's 678 pt window, and the view re-lays out to it.
    mockedFrame.mockReturnValue({ x: 0, y: 0, width: 466, height: 678 });
    rerender({});
    act(() => result.current.onLayout(layoutWithHeight(678 - HEADER_HEIGHT)));

    expect(result.current.offset).toBe(HEADER_HEIGHT);
  });

  it("keeps the header height on Android, which has no sheets", () => {
    jest.replaceProperty(Platform, "OS", "android");
    const { result } = renderHook(() => useKeyboardVerticalOffset(HEADER_HEIGHT));

    act(() => result.current.onLayout(layoutWithHeight(732)));

    expect(result.current.offset).toBe(HEADER_HEIGHT);
  });
});
