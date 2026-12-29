# 0117 — The macOS Secure Text Field Answers as an NSSecureTextField (rnm Patch)

- **Status**: Accepted
- **Date**: 2026-12-06
- **Authors**: Jakub Anderwald, Claude Code (#973)

## Context

On macOS, e-mail sign-up and log-in stopped working (#973). Text typed or pasted into the hidden password field showed as dots, but the form's state stayed empty, so every submit said "Please enter your password." Hiding a typed password while the field had focus terminated the app:

```
-becomeFirstResponder raised on RCTUISecureTextField
NSInternalInconsistencyException: 'NSSecureTextFieldCell is not secure because the secure field
editor's delegate must be an NSSecureTextField! Delegate is: <RCTUISecureTextField: 0x…>'
```

Both symptoms have one cause, in react-native-macos (rnm). Since microsoft/react-native-macos#2895 (April 2026, in rnm 0.83 and backported to 0.81 as #2894), `RCTUISecureTextField` subclasses `RCTUITextField`, an `NSTextField`. Its masking and secure keyboard input come from an `NSSecureTextFieldCell`, so the field itself isn't an `NSSecureTextField`. AppKit's secure field editor (`NSSecureTextView`) checks its delegate's class in `-setDelegate:` and throws when the field becomes first responder:

- A **click** or an AX focus goes through the event loop, which logs the exception and carries on. The field editor keeps the text but never gets its delegate, so `-[RCTUITextField textDidChange:]` never fires and React never sees the text. On 2026-12-06 the Mac mini's unified log has the exception at the exact second the #488 harness logged that its password fill did not land.
- A **programmatic** `focus()` has no handler to catch it, so the app terminates. `PasswordInput` (#853) calls `focus()` again after a toggle when the field had focus.

Upstream tracks this as microsoft/react-native-macos#3138. Its fix, #3141, is open and unreviewed as of this ADR. On the Mac mini the trigger was most likely macOS 27.2.1, installed on 2026-12-05. A TestFlight 0.4.6 build took hand-typed input on 27.0.1 on 2026-11-21, and every desktop archive since 0.4.5 (88) used the same Xcode 27.2 SDK. #3138 also reports the exception on macOS 26.6.2.

## Decision

Port upstream #3141 into `patches/react-native-macos@0.83.0.patch` (a `pnpm patch`, per `apps/desktop/CLAUDE.md`). `RCTUISecureTextField` gets two methods:

- `-isKindOfClass:` answers YES for `NSSecureTextField`, so `NSSecureTextView` accepts the field as its delegate.
- `-_shouldShowIndicators` returns NO. Once `NSSecureTextView` takes the field for an `NSSecureTextField`, it sends it this when drawing. Unanswered, that throws from `-[NSSecureTextView drawRect:]` a few minutes later (#3138). A real `NSSecureTextField` answers NO unless a private setter turns the flag on. #3141's author found this to be the only `NSSecureTextField`-only message `NSSecureTextView` sends its delegate.

`PasswordInput` stays as it is. Its refocus after a toggle is safe once AppKit accepts the field.

The hunk comes out when an rnm release fixes #3138. Until then, Dependabot's `react-native` group PR re-makes it (rnm minor) or checks that it still applies (rnm patch).

## Consequences

- **Positive**: e-mail sign-up, log-in and reset password work again on macOS, and showing or hiding the password never crashes. The patch is about 20 lines and matches upstream's proposed fix, so dropping it later is a deletion, not a merge.
- **Positive**: AppKit's real secure field editor is now wired up, so Secure Event Input and password AutoFill behave as they do in a native `NSSecureTextField`.
- **Negative**: the patch implements a private AppKit selector. If a future macOS sends the delegate another `NSSecureTextField`-only message, the field throws "unrecognized selector". The Desktop E2E check (TEST 0b) and the TestFlight by-hand checks catch the symptoms, and the unified log shows the exception. The binary defines the method and calls no private API.
- **To check on each TestFlight build until upstream ships a fix**: VoiceOver on the hidden field, Password AutoFill, and the Caps Lock indicator. `-_shouldShowIndicators` answers NO, as #3141 says a default `NSSecureTextField` does. If a native secure field shows the Caps Lock indicator and Drafto's doesn't, that is the cost of this answer, and the follow-up belongs upstream.
- **Negative**: upstream may merge a different fix, for example a real `NSSecureTextField` subclass. Then the hunk is dropped at that rnm bump, not adapted.
- **Neutral**: the patch hash changes, so every checkout and the factory's build roots reinstall `react-native-macos` once.

## Alternatives Considered

- **Make `RCTUISecureTextField` a real `NSSecureTextField` subclass that shares `RCTUITextField`'s implementation.** This was the first plan. It needs no private selector, but it reverses #2895's structure: the old `#include` trick, or a refactor of about 700 lines. That is a large patch to re-make on every rnm bump, going the opposite way from upstream's open fix.
- **Answer `isKindOfClass:` alone.** It stops the focus exception, but `NSSecureTextView` then crashes in `drawRect:` on `-_shouldShowIndicators` (#3138).
- **A JS-only fix in `PasswordInput`.** Dropping the refocus stops the crash but not the lost input, which happens on every click into the hidden field.
- **Un-secure the field and mask it in JS.** It loses Secure Event Input and password AutoFill, and a plain `NSTextField` exposes the text to accessibility clients.
