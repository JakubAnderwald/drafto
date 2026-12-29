/**
 * Window-size tokens for the mobile app's wide-window layout (ADR-0119).
 *
 * Mobile-only: web and desktop size their columns in CSS and their own
 * layouts, so these stay out of `@drafto/shared`.
 *
 * - `wideBreakpoint`: a window at least this wide (in points) gets the wide
 *   layout. It sits between the iPhone Duo's outer display (466 pt) and its
 *   inner display (669 pt portrait, 951 pt landscape), above every other
 *   iPhone in portrait, and below every iPad.
 * - `readableMaxWidth`: the widest a list or the note editor grows in the wide
 *   layout, about 75–80 characters a line at the editor's body size.
 * - `formMaxWidth`: the widest an auth form grows in the wide layout.
 */
export const layout = {
  wideBreakpoint: 600,
  readableMaxWidth: 720,
  formMaxWidth: 400,
} as const;
