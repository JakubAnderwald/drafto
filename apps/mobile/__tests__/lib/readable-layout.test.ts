import { isWideWidth, readableColumnStyle, sideInsetPadding } from "@/lib/readable-layout";
import { layout } from "@/theme/tokens";

// The wide-window layout (ADR-0119). Widths in points: iPhone 17 Pro Max 440,
// iPhone Duo outer display 466, inner display 669 (portrait) / 951 (landscape),
// 13" iPad 1032.
describe("isWideWidth", () => {
  it.each([
    [390, false],
    [440, false],
    [466, false],
    [layout.wideBreakpoint - 1, false],
    [layout.wideBreakpoint, true],
    [669, true],
    [951, true],
    [1032, true],
  ])("a %i pt window is wide: %s", (width, wide) => {
    expect(isWideWidth(width)).toBe(wide);
  });

  it("puts the breakpoint between the iPhone Duo's outer and inner displays", () => {
    expect(layout.wideBreakpoint).toBeGreaterThan(466);
    expect(layout.wideBreakpoint).toBeLessThanOrEqual(669);
  });
});

describe("readableColumnStyle", () => {
  it("leaves a narrow window exactly as it was", () => {
    expect(readableColumnStyle(466, layout.readableMaxWidth)).toEqual({});
  });

  it("holds a wide window's content in a centred column", () => {
    expect(readableColumnStyle(951, layout.readableMaxWidth)).toEqual({
      width: "100%",
      maxWidth: layout.readableMaxWidth,
      alignSelf: "center",
    });
  });

  it("uses the cap it is given (the auth forms' narrower column)", () => {
    expect(readableColumnStyle(669, layout.formMaxWidth)).toEqual(
      expect.objectContaining({ maxWidth: layout.formMaxWidth }),
    );
  });

  // The iPhone Duo keeps an 84 pt strip on one side of a display for its
  // status pill, and reports it as a side safe-area inset.
  it("moves a narrow window's content out of the side insets", () => {
    expect(readableColumnStyle(466, layout.readableMaxWidth, { left: 0, right: 84 })).toEqual({
      marginLeft: 0,
      marginRight: 84,
    });
  });

  it("keeps the full cap on a wide window whose column already clears the insets", () => {
    // (951 - 720) / 2 = 115.5 pt each side, more than the 84 pt inset.
    expect(readableColumnStyle(951, layout.readableMaxWidth, { left: 0, right: 84 })).toEqual({
      width: "100%",
      maxWidth: layout.readableMaxWidth,
      alignSelf: "center",
    });
  });

  it("shrinks a wide window's column until, centred, it clears the larger inset", () => {
    expect(readableColumnStyle(800, layout.readableMaxWidth, { left: 20, right: 84 })).toEqual({
      width: "100%",
      maxWidth: 800 - 2 * 84,
      alignSelf: "center",
    });
  });
});

describe("sideInsetPadding", () => {
  it("adds nothing without side insets", () => {
    expect(sideInsetPadding(390)).toEqual({});
    expect(sideInsetPadding(951, { left: 0, right: 0 })).toEqual({});
  });

  it("pads each side by its own inset on a narrow window", () => {
    expect(sideInsetPadding(466, { left: 0, right: 84 })).toEqual({
      paddingLeft: 0,
      paddingRight: 84,
    });
  });

  it("pads both sides by the larger inset on a wide window, so centred content stays centred", () => {
    expect(sideInsetPadding(951, { left: 0, right: 84 })).toEqual({ paddingHorizontal: 84 });
  });
});
