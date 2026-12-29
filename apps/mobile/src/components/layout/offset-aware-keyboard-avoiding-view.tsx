import { KeyboardAvoidingView, type KeyboardAvoidingViewProps } from "react-native";

/** The KeyboardAvoidingView internal that re-measures its keyboard padding. */
interface KeyboardAvoidingInternals {
  _updateBottomIfNecessary?: () => unknown;
}

/**
 * A KeyboardAvoidingView that re-measures when its `keyboardVerticalOffset`
 * changes, not only on a keyboard event or a change in its own height.
 *
 * React Native's view keeps the padding it worked out with the old offset.
 * When the window changes shape with the keyboard up (an iPhone Duo's inner
 * display turned between upright and sideways), the view's own layout fires
 * first, while the offset is still the old window's, and the corrected offset
 * arrives one render later; without this the toolbar stays behind the
 * keyboard by the difference in header height (ADR-0119).
 *
 * It calls the same internal React Native calls on those events. A unit test
 * pins that the internal still exists, so a React Native upgrade that renames
 * it fails there instead of quietly bringing the bug back.
 */
export class OffsetAwareKeyboardAvoidingView extends KeyboardAvoidingView {
  componentDidUpdate(prevProps: Readonly<KeyboardAvoidingViewProps>, prevState: Readonly<object>) {
    super.componentDidUpdate?.(prevProps, prevState);
    if (prevProps.keyboardVerticalOffset !== this.props.keyboardVerticalOffset) {
      void (this as unknown as KeyboardAvoidingInternals)._updateBottomIfNecessary?.();
    }
  }
}
