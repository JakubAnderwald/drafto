import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";

import { AppMenuItem } from "@/components/sidebar/app-menu-item";
import { LanguageMenu } from "@/components/sidebar/language-menu";
import { IconButton } from "@/components/ui/icon-button";
import { EllipsisIcon } from "@/components/ui/icons/ellipsis-icon";
import { useTranslation } from "@/hooks/use-translation";
import { focusView } from "@/lib/focus-view";
import { useTheme } from "@/providers/theme-provider";
import { fontFamily, fontSizes, radii, spacing, type SemanticColors } from "@/theme/tokens";

const FOCUS_DELAY_MS = 50;
/** Marks Escape as handled so AppKit does not also beep for it. */
const ESCAPE_KEY_EVENTS = [{ key: "Escape" }];

export interface AppMenuSlots {
  /** The ⋯ button that toggles the menu. Render it where the menu belongs (the user row). */
  trigger: ReactElement;
  /**
   * `onLayout` for the section the menu opens above. The section must sit flush with the bottom
   * of the AppMenu host: the menu is positioned from the host's bottom edge by its height.
   */
  onAnchorLayout: (event: LayoutChangeEvent) => void;
}

interface AppMenuProps {
  onSignOut: () => void;
  /** Called when "Delete account…" is chosen. Never called while offline. */
  onDeleteAccount: () => void;
  /** Deleting an account needs the server, so its item is disabled while offline. */
  isOffline: boolean;
  /** The content the menu floats over. Place `trigger` and `onAnchorLayout` inside it. */
  children: (slots: AppMenuSlots) => ReactNode;
}

/**
 * The sidebar's ⋯ app menu. It mirrors the web `AppMenu` but lists only what macOS has:
 * the language, Sign out and Delete account.
 *
 * AppMenu hosts the content it floats over instead of rendering the menu beside its trigger.
 * On react-native-macos a view laid out outside its parent's bounds is not reliably
 * hit-testable, so the click-outside backdrop and the menu render as the last children of a
 * host that spans the whole sidebar, and every clickable pixel stays inside its parent.
 * `Modal` is avoided because it is unproven on react-native-macos.
 *
 * The menu closes on the trigger, on choosing an item, on Escape, or on a click anywhere else in
 * the sidebar. Clicks in the note list or editor do not reach the backdrop, so they leave it open.
 */
export function AppMenu({ onSignOut, onDeleteAccount, isOffline, children }: AppMenuProps) {
  const { t } = useTranslation();
  const { semantic } = useTheme();
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  const [isOpen, setIsOpen] = useState(false);
  const [anchorHeight, setAnchorHeight] = useState(0);
  const menuRef = useRef<View>(null);

  const close = useCallback(() => setIsOpen(false), []);
  const onAnchorLayout = useCallback((event: LayoutChangeEvent) => {
    setAnchorHeight(event.nativeEvent.layout.height);
  }, []);
  const onMenuKeyDown = useCallback(
    (event: { nativeEvent: { key: string } }) => {
      if (event.nativeEvent.key === "Escape") close();
    },
    [close],
  );

  // Give the open menu keyboard focus, as a native menu has, so Escape reaches its onKeyDown.
  // Through the native focus command: `View#focus()` does nothing for a plain view on
  // react-native-macos 0.83. Deferred like the app's other focus calls: a focus command sent
  // before the native view is mounted is dropped.
  useEffect(() => {
    if (!isOpen) return;
    const timer = setTimeout(() => focusView(menuRef.current), FOCUS_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isOpen]);

  const trigger = (
    <IconButton
      onPress={() => setIsOpen((open) => !open)}
      accessibilityLabel={t("nav.appMenu")}
      accessibilityState={{ expanded: isOpen }}
      testID="app-menu-trigger"
    >
      <EllipsisIcon size={16} color={semantic.fgMuted} />
    </IconButton>
  );

  return (
    <View style={styles.host}>
      {children({ trigger, onAnchorLayout })}
      {isOpen ? (
        <>
          <Pressable testID="app-menu-backdrop" style={StyleSheet.absoluteFill} onPress={close} />
          <View
            ref={menuRef}
            testID="app-menu"
            accessibilityRole="menu"
            style={[styles.menu, { bottom: anchorHeight + spacing.xs }]}
            focusable
            // @ts-expect-error -- RN macOS supports onKeyDown, keyDownEvents and enableFocusRing but types are incomplete
            onKeyDown={onMenuKeyDown}
            keyDownEvents={ESCAPE_KEY_EVENTS}
            enableFocusRing={false}
          >
            <LanguageMenu onChosen={close} />
            <View style={styles.separator} />
            <AppMenuItem
              label={t("common.signOut")}
              testID="logout-button"
              onPress={() => {
                close();
                onSignOut();
              }}
            />
            <View style={styles.separator} />
            <AppMenuItem
              label={t("native.mac.deleteAccount")}
              accessibilityLabel={t("account.deleteTitle")}
              testID="delete-account-menu-item"
              variant="danger"
              disabled={isOffline}
              onPress={() => {
                if (isOffline) return;
                close();
                onDeleteAccount();
              }}
            />
            {isOffline ? (
              <Text style={styles.offlineNote}>{t("native.settings.deleteOffline")}</Text>
            ) : null}
          </View>
        </>
      ) : null}
    </View>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    host: {
      flex: 1,
    },
    menu: {
      position: "absolute",
      left: spacing.sm,
      right: spacing.sm,
      paddingVertical: spacing.xs,
      backgroundColor: semantic.bg,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: semantic.borderStrong,
      // shadowColor hex is allowed by the design-system lint (color/bg/border only).
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.15,
      shadowRadius: 12,
    },
    separator: {
      height: 1,
      marginVertical: spacing.xs,
      // Matches the web menu's `border-outline-variant` separator.
      backgroundColor: semantic.outlineVariant,
    },
    offlineNote: {
      fontSize: fontSizes.xs,
      color: semantic.fgMuted,
      paddingHorizontal: spacing.md,
      paddingBottom: spacing.xs,
      fontFamily: fontFamily.sans,
    },
  });
