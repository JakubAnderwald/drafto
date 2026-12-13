import React, { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaFrame } from "react-native-safe-area-context";

import { render, fireEvent } from "../helpers/test-utils";
import { ReadableColumn } from "@/components/layout/readable-column";
import { layout } from "@/theme/tokens";

const mockedFrame = jest.mocked(useSafeAreaFrame);

function frame(width: number) {
  return { x: 0, y: 0, width, height: 900 };
}

function Counter() {
  const [count, setCount] = useState(0);
  return (
    <Pressable testID="counter" onPress={() => setCount((c) => c + 1)}>
      <Text>{`count ${count}`}</Text>
    </Pressable>
  );
}

describe("ReadableColumn", () => {
  afterEach(() => {
    mockedFrame.mockImplementation(() => ({ x: 0, y: 0, width: 390, height: 844 }));
  });

  it("adds nothing on a phone", () => {
    mockedFrame.mockReturnValue(frame(466));
    const { getByTestId } = render(
      <ReadableColumn testID="column" style={{ padding: 4 }}>
        <View />
      </ReadableColumn>,
    );

    expect(StyleSheet.flatten(getByTestId("column").props.style)).toEqual({ padding: 4 });
  });

  it("centres its children in a capped column on a wide window", () => {
    mockedFrame.mockReturnValue(frame(951));
    const { getByTestId } = render(
      <ReadableColumn testID="column">
        <View />
      </ReadableColumn>,
    );

    expect(StyleSheet.flatten(getByTestId("column").props.style)).toEqual({
      width: "100%",
      maxWidth: layout.readableMaxWidth,
      alignSelf: "center",
    });
  });

  it("takes a narrower cap", () => {
    mockedFrame.mockReturnValue(frame(669));
    const { getByTestId } = render(
      <ReadableColumn testID="column" maxWidth={layout.formMaxWidth}>
        <View />
      </ReadableColumn>,
    );

    expect(StyleSheet.flatten(getByTestId("column").props.style).maxWidth).toBe(
      layout.formMaxWidth,
    );
  });

  it("keeps its children mounted across a fold and an unfold", () => {
    mockedFrame.mockReturnValue(frame(669));
    // A fresh element each time, as a frame change re-renders the real hook's
    // context consumers.
    const ui = () => (
      <ReadableColumn testID="column">
        <Counter />
      </ReadableColumn>
    );
    const { getByTestId, getByText, rerender } = render(ui());
    fireEvent.press(getByTestId("counter"));
    fireEvent.press(getByTestId("counter"));

    mockedFrame.mockReturnValue(frame(466));
    rerender(ui());
    expect(StyleSheet.flatten(getByTestId("column").props.style)).toEqual({});
    mockedFrame.mockReturnValue(frame(951));
    rerender(ui());

    // The state survived both resizes: nothing below the column remounted.
    expect(getByText("count 2")).toBeTruthy();
  });
});
