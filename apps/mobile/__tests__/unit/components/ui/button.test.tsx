import React from "react";
import * as ReactNative from "react-native";
import { StyleSheet, Text, type StyleProp, type ViewStyle } from "react-native";

import { render, fireEvent } from "../../../helpers/test-utils";
import { Button, type ButtonVariant } from "../../../../src/components/ui/button";
import { colors, semanticDark, semanticLight } from "@/theme/tokens";

type PressableStyle = (state: { pressed: boolean }) => StyleProp<ViewStyle>;

/** The resting and pressed background of a rendered Button, read from Pressable's style callback. */
function backgrounds(variant: ButtonVariant, extraProps: { disabled?: boolean } = {}) {
  const { UNSAFE_root } = render(<Button title="Colors" variant={variant} {...extraProps} />);
  const [pressable] = UNSAFE_root.findAll(
    (node: { props: { style?: unknown } }) => typeof node.props.style === "function",
  );
  const styleFor = pressable.props.style as PressableStyle;
  return {
    resting: StyleSheet.flatten(styleFor({ pressed: false })).backgroundColor,
    pressed: StyleSheet.flatten(styleFor({ pressed: true })).backgroundColor,
  };
}

describe("Button", () => {
  it("renders with title", () => {
    const { getByText } = render(<Button title="Save" />);
    expect(getByText("Save")).toBeTruthy();
  });

  it("calls onPress when pressed", () => {
    const onPress = jest.fn();
    const { getByText } = render(<Button title="Press me" onPress={onPress} />);
    fireEvent.press(getByText("Press me"));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it.each(["primary", "secondary", "ghost", "danger"] as const)("renders %s variant", (variant) => {
    const { getByText } = render(<Button title="Variant" variant={variant} />);
    expect(getByText("Variant")).toBeTruthy();
  });

  it.each(["sm", "md", "lg"] as const)("renders %s size", (size) => {
    const { getByText } = render(<Button title="Sized" size={size} />);
    expect(getByText("Sized")).toBeTruthy();
  });

  it("does not call onPress when disabled", () => {
    const onPress = jest.fn();
    const { getByText } = render(<Button title="Disabled" onPress={onPress} disabled />);
    fireEvent.press(getByText("Disabled"));
    expect(onPress).not.toHaveBeenCalled();
  });

  it("shows ActivityIndicator when loading", () => {
    const { queryByText, UNSAFE_getByType } = render(<Button title="Loading" loading />);
    expect(queryByText("Loading")).toBeNull();
    const ActivityIndicator = require("react-native").ActivityIndicator;
    expect(UNSAFE_getByType(ActivityIndicator)).toBeTruthy();
  });

  it("does not call onPress when loading", () => {
    const onPress = jest.fn();
    const { getByTestId } = render(
      <Button title="Loading" onPress={onPress} loading testID="loading-btn" />,
    );
    fireEvent.press(getByTestId("loading-btn"));
    expect(onPress).not.toHaveBeenCalled();
  });

  it("renders leftIcon when provided", () => {
    const { getByText } = render(<Button title="With icon" leftIcon={<Text>ICON</Text>} />);
    expect(getByText("ICON")).toBeTruthy();
    expect(getByText("With icon")).toBeTruthy();
  });

  it("applies testID", () => {
    const { getByTestId } = render(<Button title="Tagged" testID="my-button" />);
    expect(getByTestId("my-button")).toBeTruthy();
  });

  it("uses title as default accessibilityLabel", () => {
    const { getByLabelText } = render(<Button title="Submit" />);
    expect(getByLabelText("Submit")).toBeTruthy();
  });

  it("uses custom accessibilityLabel when provided", () => {
    const { getByLabelText } = render(
      <Button title="Submit" accessibilityLabel="Submit the form" />,
    );
    expect(getByLabelText("Submit the form")).toBeTruthy();
  });

  describe("danger variant colors", () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it.each([
      ["light", semanticLight],
      ["dark", semanticDark],
    ] as const)("presses to the %s theme's errorHover token", (scheme, semantic) => {
      jest.spyOn(ReactNative, "useColorScheme").mockReturnValue(scheme);

      const { resting, pressed } = backgrounds("danger");

      expect(resting).toBe(colors.error);
      expect(pressed).toBe(semantic.errorHover);
    });

    it("keeps the resting background while disabled", () => {
      const { resting, pressed } = backgrounds("danger", { disabled: true });

      expect(pressed).toBe(colors.error);
      expect(resting).toBe(colors.error);
    });
  });
});
