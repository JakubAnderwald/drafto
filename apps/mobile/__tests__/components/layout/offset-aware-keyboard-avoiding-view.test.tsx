import React, { createRef } from "react";
import { Text } from "react-native";

import { render } from "../../helpers/test-utils";
import { OffsetAwareKeyboardAvoidingView } from "@/components/layout/offset-aware-keyboard-avoiding-view";

type Internals = { _updateBottomIfNecessary: () => Promise<void> };

function renderView(offset: number, ref: React.RefObject<OffsetAwareKeyboardAvoidingView | null>) {
  return (
    <OffsetAwareKeyboardAvoidingView ref={ref} behavior="padding" keyboardVerticalOffset={offset}>
      <Text>Editor</Text>
    </OffsetAwareKeyboardAvoidingView>
  );
}

describe("OffsetAwareKeyboardAvoidingView", () => {
  it("still finds React Native's re-measure internal (fails on an upgrade that renames it)", () => {
    const ref = createRef<OffsetAwareKeyboardAvoidingView>();
    render(renderView(24, ref));

    const internals = ref.current as unknown as Partial<Internals>;
    expect(typeof internals._updateBottomIfNecessary).toBe("function");
  });

  it("re-measures when the offset changes (the iPhone Duo's inner display turned)", () => {
    const ref = createRef<OffsetAwareKeyboardAvoidingView>();
    const { rerender } = render(renderView(24, ref));
    const internals = ref.current as unknown as Internals;
    const update = jest.spyOn(internals, "_updateBottomIfNecessary");

    rerender(renderView(82, ref));

    expect(update).toHaveBeenCalledTimes(1);
  });

  it("doesn't re-measure on a render that keeps the offset", () => {
    const ref = createRef<OffsetAwareKeyboardAvoidingView>();
    const { rerender } = render(renderView(24, ref));
    const internals = ref.current as unknown as Internals;
    const update = jest.spyOn(internals, "_updateBottomIfNecessary");

    rerender(renderView(24, ref));

    expect(update).not.toHaveBeenCalled();
  });
});
