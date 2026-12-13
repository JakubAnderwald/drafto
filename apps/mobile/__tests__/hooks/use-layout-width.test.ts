import { renderHook } from "@testing-library/react-native";
import { useSafeAreaFrame, useSafeAreaInsets } from "react-native-safe-area-context";

import { useLayoutWidth } from "@/hooks/use-layout-width";
import { useReadableLayout } from "@/hooks/use-readable-layout";
import { layout } from "@/theme/tokens";

const mockedFrame = jest.mocked(useSafeAreaFrame);

function frame(width: number, height = 900) {
  return { x: 0, y: 0, width, height };
}

describe("useLayoutWidth", () => {
  afterEach(() => {
    mockedFrame.mockImplementation(() => frame(390, 844));
  });

  it("reads a phone as narrow", () => {
    mockedFrame.mockReturnValue(frame(466));
    const { result } = renderHook(() => useLayoutWidth());

    expect(result.current).toEqual({ width: 466, isWide: false });
  });

  it("reads the iPhone Duo's inner display as wide", () => {
    mockedFrame.mockReturnValue(frame(669));
    const { result } = renderHook(() => useLayoutWidth());

    expect(result.current).toEqual({ width: 669, isWide: true });
  });

  it("counts a window exactly at the breakpoint as wide", () => {
    mockedFrame.mockReturnValue(frame(layout.wideBreakpoint));
    const { result } = renderHook(() => useLayoutWidth());

    expect(result.current.isWide).toBe(true);
  });

  it("follows the frame when the window is resized (a fold, then an unfold)", () => {
    mockedFrame.mockReturnValue(frame(669));
    const { result, rerender } = renderHook(() => useLayoutWidth());
    expect(result.current.isWide).toBe(true);

    mockedFrame.mockReturnValue(frame(466));
    rerender({});
    expect(result.current).toEqual({ width: 466, isWide: false });

    mockedFrame.mockReturnValue(frame(951));
    rerender({});
    expect(result.current).toEqual({ width: 951, isWide: true });
  });
});

describe("useReadableLayout", () => {
  afterEach(() => {
    mockedFrame.mockImplementation(() => frame(390, 844));
  });

  it("gives a narrow window no column", () => {
    mockedFrame.mockReturnValue(frame(466));
    const { result } = renderHook(() => useReadableLayout());

    expect(result.current).toEqual({ isWide: false, columnStyle: {}, sideInsetStyle: {} });
  });

  it("keeps content out of the iPhone Duo's status-pill strip (a side safe-area inset)", () => {
    mockedFrame.mockReturnValue(frame(466, 678));
    const mockedInsets = jest.mocked(useSafeAreaInsets);
    const defaultInsets = mockedInsets.getMockImplementation();
    mockedInsets.mockReturnValue({ top: 0, bottom: 34, left: 0, right: 84 });
    try {
      const { result } = renderHook(() => useReadableLayout());

      expect(result.current.columnStyle).toEqual({ marginLeft: 0, marginRight: 84 });
      expect(result.current.sideInsetStyle).toEqual({ paddingLeft: 0, paddingRight: 84 });
    } finally {
      if (defaultInsets) mockedInsets.mockImplementation(defaultInsets);
    }
  });

  it("caps a wide window at the readable width by default", () => {
    mockedFrame.mockReturnValue(frame(951));
    const { result } = renderHook(() => useReadableLayout());

    expect(result.current.isWide).toBe(true);
    expect(result.current.columnStyle).toEqual({
      width: "100%",
      maxWidth: layout.readableMaxWidth,
      alignSelf: "center",
    });
  });

  it("caps an auth form at the form width", () => {
    mockedFrame.mockReturnValue(frame(669));
    const { result } = renderHook(() => useReadableLayout(layout.formMaxWidth));

    expect(result.current.columnStyle.maxWidth).toBe(layout.formMaxWidth);
  });

  it("keeps the same style object while the width is unchanged", () => {
    mockedFrame.mockReturnValue(frame(951));
    const { result, rerender } = renderHook(() => useReadableLayout());
    const first = result.current.columnStyle;

    rerender({});

    expect(result.current.columnStyle).toBe(first);
  });
});
