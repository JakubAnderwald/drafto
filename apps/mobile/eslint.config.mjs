import expoFlat from "eslint-config-expo/flat.js";
import prettier from "eslint-config-prettier";

// Design system guardrails for React Native (mobile).
// Forbid hardcoded typography scale (fontSize: <number>) and hex color string
// literals assigned to color/backgroundColor/borderColor props, or to the
// custom color keys bg/bgPressed/text that components build styles from (such
// as the Button's variant colors) — forces code through the shared tokens in
// apps/mobile/src/theme/tokens.ts.
// To suppress for a legitimate exception (e.g. an emoji glyph sized as a
// visual, not typography), add:
//   // eslint-disable-next-line no-restricted-syntax -- <reason>
// on the preceding line.
const designSystemRestrictedSyntax = [
  {
    // Matches numeric Literal nodes (value is a number) assigned to fontSize.
    // esquery treats Literal.value as its JS type, so we target the `raw`
    // string representation to catch integer and decimal literals.
    selector: "Property[key.name='fontSize'] > Literal[raw=/^[0-9]+(?:\\.[0-9]+)?$/]",
    message:
      "Use fontSizes tokens from @/theme/tokens (fontSizes.md, fontSizes.xl, ...) instead of raw numeric fontSize values. See docs/features/design-system.md.",
  },
  {
    // Note: `shadowColor` is intentionally excluded — React Native's native
    // shadow API takes a bare color (typically `"#000"`) and separates the
    // intensity via `shadowOpacity`/`shadowRadius`, so there is no semantic
    // shadow-color token to swap in.
    selector:
      "Property[key.name=/^(backgroundColor|color|borderColor|borderTopColor|borderBottomColor|borderLeftColor|borderRightColor|tintColor|bg|bgPressed|text)$/] > Literal[value=/^#[0-9a-fA-F]{3,8}$/]",
    message:
      "Use semantic or palette tokens from @/theme/tokens (semantic.fg, colors.primary[500], ...) instead of raw hex color values. See docs/features/design-system.md.",
  },
];

// Window-size guardrail (ADR-0119). `Dimensions.get()` is read once and never
// follows a resize, and on iOS `Dimensions` can miss a window resize entirely
// (an iPhone Duo folding or unfolding). Layout reads the window through
// `useLayoutWidth` / `useReadableLayout` (src/hooks), which follow the
// safe-area frame, or the frame itself (`useSafeAreaFrame`).
const windowSizeRestrictedSyntax = [
  {
    selector: "CallExpression[callee.object.name='Dimensions'][callee.property.name='get']",
    message:
      "Don't read Dimensions.get() for layout: it misses window resizes (iPhone Duo fold/unfold, iPad multitasking). Use useLayoutWidth / useReadableLayout from @/hooks or useSafeAreaFrame. See ADR-0119.",
  },
];

// Localization guardrail — see docs/features/localization.md. User-facing text belongs in the
// shared catalogue, in English and Polish. Brand names, language names and message keys
// ("native.sync.done") are not text.
const TEXT =
  "^(?!\\s*(?:Drafto|Google|Apple|English|Polski|[a-z]\\w*(?:\\.\\w+)+)\\s*$)[\\s\\S]*[A-Za-z]{2}";
const TEXT_PROPS =
  "/^(?:accessibilityLabel|accessibilityHint|title|subtitle|placeholder|label|errorText)$/";
// The same words as object keys: screen options, option lists and alert buttons.
const TEXT_KEYS =
  "/^(?:title|headerTitle|headerBackTitle|tabBarLabel|label|accessibilityLabel|text)$/";
const HARDCODED_TEXT_MESSAGE =
  'Put user-facing text in the shared catalogue and show it with `t("…")` from `useTranslation()`. See docs/features/localization.md.';
const TEXT_LITERAL = `:matches(Literal[value=/${TEXT}/], TemplateLiteral:has(> TemplateElement[value.raw=/${TEXT}/]))`;
// A text on its own, or as a branch of `a ? "x" : "y"` / `a ?? "x"`.
const TEXT_VALUES = [
  `> ${TEXT_LITERAL}`,
  `> :matches(ConditionalExpression, LogicalExpression) > ${TEXT_LITERAL}`,
];

const localizationRestrictedSyntax = [
  `JSXText[value=/${TEXT}/]`,
  `JSXAttribute[name.name=${TEXT_PROPS}] > Literal[value=/${TEXT}/]`,
  ...TEXT_VALUES.flatMap((value) => [
    `:matches(JSXElement, JSXFragment) > JSXExpressionContainer ${value}`,
    `JSXAttribute[name.name=${TEXT_PROPS}] > JSXExpressionContainer ${value}`,
    `Property[key.name=${TEXT_KEYS}] ${value}`,
    `CallExpression[callee.object.name='Alert'][callee.property.name='alert'] ${value}`,
  ]),
  // The second argument is the toast's kind.
  `CallExpression[callee.name='showToast'] > ${TEXT_LITERAL}:first-child`,
].map((selector) => ({ selector, message: HARDCODED_TEXT_MESSAGE }));

/** @type {import("eslint").Linter.Config[]} */
const eslintConfig = [
  ...expoFlat,
  prettier,
  {
    ignores: [".expo/**", "dist/**", "node_modules/**"],
  },
  {
    // Scope guardrails to UI source trees; keep tests, configs, and scripts out
    // to avoid false positives on mock values and build config.
    files: ["src/**/*.{ts,tsx}", "app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...designSystemRestrictedSyntax,
        ...windowSizeRestrictedSyntax,
        ...localizationRestrictedSyntax,
      ],
    },
  },
  {
    // Its labels name timing marks in the log; nobody sees them in the app.
    files: ["src/lib/performance.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...designSystemRestrictedSyntax,
        ...windowSizeRestrictedSyntax,
      ],
    },
  },
];

export default eslintConfig;
