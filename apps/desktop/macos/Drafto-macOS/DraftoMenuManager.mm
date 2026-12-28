#import "DraftoMenuManager.h"
#import <Cocoa/Cocoa.h>

// The app delegate's action that brings the main window back after it was closed. Sent
// nil-targeted through the responder chain, so this module doesn't depend on AppDelegate.
static SEL DraftoShowMainWindowSelector(void) {
  return NSSelectorFromString(@"showMainWindow:");
}

@implementation DraftoMenuManager {
  BOOL _hasListeners;
  NSMenuItem *_themeLightItem;
  NSMenuItem *_themeDarkItem;
  NSMenuItem *_themeSystemItem;
  // The current titles, and the item each one belongs to, by key. JS sends them from the shared
  // catalogue (src/lib/native/menu-titles.ts), which has every key used below.
  NSDictionary<NSString *, NSString *> *_titles;
  NSMutableDictionary<NSString *, NSMenuItem *> *_titledItems;
  // Actions JS currently handles (MenuProvider reports them via setEnabledActions). nil until
  // the first report, meaning every item stays enabled.
  NSSet<NSString *> *_enabledActions;
}

RCT_EXPORT_MODULE();

+ (BOOL)requiresMainQueueSetup {
  return NO;
}

- (NSArray<NSString *> *)supportedEvents {
  return @[@"onMenuAction"];
}

- (void)startObserving {
  _hasListeners = YES;
}

- (void)stopObserving {
  _hasListeners = NO;
}

#pragma mark - Menu Action Handler

- (void)handleMenuAction:(NSMenuItem *)sender {
  NSString *action = sender.representedObject;
  if (action && _hasListeners) {
    // A Drafto command chosen while the window is closed (e.g. ⌘N after ⌘W) would otherwise
    // run in the hidden window. Bring it back first; a no-op when it is already in front.
    [NSApp sendAction:DraftoShowMainWindowSelector() to:nil from:sender];
    [self sendEventWithName:@"onMenuAction" body:@{@"action": action}];
  }
}

// Every JS-bridged item has this module as its target, so AppKit asks here whether it is
// enabled — on menu open and before firing a key equivalent. An item no JS code handles (New
// Note, Search, Find… on the login screen) is disabled instead of doing nothing, which Mac App
// Review rejects. Find… stays enabled whenever the note editor's WebView exists, because the
// main screen that hosts the editor registers findInNote (ADR-0028: ⌘F must never reach it).
- (BOOL)validateMenuItem:(NSMenuItem *)menuItem {
  NSString *action = menuItem.representedObject;
  if (![action isKindOfClass:[NSString class]] || _enabledActions == nil) {
    return YES;
  }
  return [_enabledActions containsObject:action];
}

#pragma mark - Titles

// Sets the item's title, and its submenu's: the menu bar shows the submenu's.
- (void)applyTitleForKey:(NSString *)titleKey toItem:(NSMenuItem *)item {
  NSString *title = _titles[titleKey];
  if (!title) return;
  item.title = title;
  item.submenu.title = title;
}

// An item without a title yet. It gets the one for titleKey, now and on every language change.
- (NSMenuItem *)itemWithTitleKey:(NSString *)titleKey action:(SEL)action keyEquivalent:(NSString *)key {
  NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:@"" action:action keyEquivalent:key];
  _titledItems[titleKey] = item;
  [self applyTitleForKey:titleKey toItem:item];
  return item;
}

- (NSMenuItem *)itemWithTitleKey:(NSString *)titleKey submenu:(NSMenu *)submenu {
  NSMenuItem *item = [self itemWithTitleKey:titleKey action:nil keyEquivalent:@""];
  item.submenu = submenu;
  [self applyTitleForKey:titleKey toItem:item];
  return item;
}

#pragma mark - Menu Construction Helpers

- (NSMenuItem *)menuItemWithTitleKey:(NSString *)titleKey
                              action:(NSString *)actionName
                       keyEquivalent:(NSString *)key
                        modifierMask:(NSEventModifierFlags)mask {
  NSMenuItem *item = [self itemWithTitleKey:titleKey
                                     action:@selector(handleMenuAction:)
                              keyEquivalent:key];
  item.target = self;
  item.representedObject = actionName;
  item.keyEquivalentModifierMask = mask;
  return item;
}

- (NSMenuItem *)standardItemWithTitleKey:(NSString *)titleKey
                                  action:(SEL)action
                           keyEquivalent:(NSString *)key {
  NSMenuItem *item = [self itemWithTitleKey:titleKey action:action keyEquivalent:key];
  // nil target = first responder chain (standard AppKit pattern)
  item.target = nil;
  return item;
}

#pragma mark - Build Menus

- (NSMenu *)buildAppMenu {
  NSMenu *menu = [[NSMenu alloc] initWithTitle:@"Drafto"];

  [menu addItem:[self standardItemWithTitleKey:@"about"
                                        action:@selector(orderFrontStandardAboutPanel:)
                                 keyEquivalent:@""]];
  [menu addItem:[NSMenuItem separatorItem]];

  // No Settings… item: the app has no settings window. Appearance lives in View → Appearance
  // and the account actions in the sidebar's account menu. A Settings… item that does nothing
  // is a Mac App Review rejection.

  NSMenu *servicesMenu = [[NSMenu alloc] initWithTitle:@""];
  [NSApp setServicesMenu:servicesMenu];
  [menu addItem:[self itemWithTitleKey:@"services" submenu:servicesMenu]];
  [menu addItem:[NSMenuItem separatorItem]];

  NSMenuItem *hide = [self standardItemWithTitleKey:@"hide"
                                             action:@selector(hide:)
                                      keyEquivalent:@"h"];
  [menu addItem:hide];

  NSMenuItem *hideOthers = [self standardItemWithTitleKey:@"hideOthers"
                                                   action:@selector(hideOtherApplications:)
                                            keyEquivalent:@"h"];
  hideOthers.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagOption;
  [menu addItem:hideOthers];

  NSMenuItem *showAll = [self standardItemWithTitleKey:@"showAll"
                                                action:@selector(unhideAllApplications:)
                                         keyEquivalent:@""];
  [menu addItem:showAll];
  [menu addItem:[NSMenuItem separatorItem]];

  NSMenuItem *quit = [self standardItemWithTitleKey:@"quit"
                                             action:@selector(terminate:)
                                      keyEquivalent:@"q"];
  [menu addItem:quit];

  return menu;
}

- (NSMenu *)buildFileMenu {
  NSMenu *menu = [[NSMenu alloc] initWithTitle:@""];

  [menu addItem:[self menuItemWithTitleKey:@"newNote"
                                    action:@"newNote"
                             keyEquivalent:@"n"
                              modifierMask:NSEventModifierFlagCommand]];

  [menu addItem:[self menuItemWithTitleKey:@"newNotebook"
                                    action:@"newNotebook"
                             keyEquivalent:@"n"
                              modifierMask:NSEventModifierFlagCommand | NSEventModifierFlagShift]];

  [menu addItem:[NSMenuItem separatorItem]];

  [menu addItem:[self standardItemWithTitleKey:@"closeWindow"
                                        action:@selector(performClose:)
                                 keyEquivalent:@"w"]];

  return menu;
}

- (NSMenu *)buildEditMenu {
  NSMenu *menu = [[NSMenu alloc] initWithTitle:@""];

  [menu addItem:[self standardItemWithTitleKey:@"undo" action:@selector(undo:) keyEquivalent:@"z"]];

  NSMenuItem *redo = [self standardItemWithTitleKey:@"redo" action:@selector(redo:) keyEquivalent:@"z"];
  redo.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagShift;
  [menu addItem:redo];

  [menu addItem:[NSMenuItem separatorItem]];
  [menu addItem:[self standardItemWithTitleKey:@"cut" action:@selector(cut:) keyEquivalent:@"x"]];
  [menu addItem:[self standardItemWithTitleKey:@"copy" action:@selector(copy:) keyEquivalent:@"c"]];
  [menu addItem:[self standardItemWithTitleKey:@"paste" action:@selector(paste:) keyEquivalent:@"v"]];
  [menu addItem:[self standardItemWithTitleKey:@"selectAll" action:@selector(selectAll:) keyEquivalent:@"a"]];

  [menu addItem:[NSMenuItem separatorItem]];

  // Find submenu.
  //
  // These items MUST be bound here (target = self, via the onMenuAction bridge),
  // not left to AppKit's default Edit ▸ Find. `setupMenus` replaces the ENTIRE
  // main menu, so the storyboard's built-in Find item is gone. Without a menu
  // key-equivalent for Cmd+F, the key is no longer absorbed by the menu and
  // instead leaks to the focused tentap WKWebView, whose unhandled-key forward
  // up the responder chain crashes react-native-macos with an
  // NSInvalidArgumentException (nil inserted into NSArray). Using a concrete
  // target keeps each item enabled so its key-equivalent always fires and the
  // key never reaches the WebView. See docs/adr/0028-desktop-find-in-note.md.
  NSMenu *findMenu = [[NSMenu alloc] initWithTitle:@""];

  [findMenu addItem:[self menuItemWithTitleKey:@"findInNote"
                                        action:@"findInNote"
                                 keyEquivalent:@"f"
                                  modifierMask:NSEventModifierFlagCommand]];

  [findMenu addItem:[self menuItemWithTitleKey:@"findNext"
                                        action:@"findNext"
                                 keyEquivalent:@"g"
                                  modifierMask:NSEventModifierFlagCommand]];

  [findMenu addItem:[self menuItemWithTitleKey:@"findPrevious"
                                        action:@"findPrevious"
                                 keyEquivalent:@"g"
                                  modifierMask:NSEventModifierFlagCommand | NSEventModifierFlagShift]];

  [menu addItem:[self itemWithTitleKey:@"find" submenu:findMenu]];

  return menu;
}

- (NSMenu *)buildViewMenu {
  NSMenu *menu = [[NSMenu alloc] initWithTitle:@""];

  [menu addItem:[self menuItemWithTitleKey:@"toggleSidebar"
                                    action:@"toggleSidebar"
                             keyEquivalent:@"s"
                              modifierMask:NSEventModifierFlagCommand | NSEventModifierFlagShift]];

  [menu addItem:[NSMenuItem separatorItem]];

  [menu addItem:[self menuItemWithTitleKey:@"search"
                                    action:@"openSearch"
                             keyEquivalent:@"k"
                              modifierMask:NSEventModifierFlagCommand]];

  [menu addItem:[self menuItemWithTitleKey:@"trash"
                                    action:@"showTrash"
                             keyEquivalent:@"t"
                              modifierMask:NSEventModifierFlagCommand | NSEventModifierFlagShift]];

  [menu addItem:[NSMenuItem separatorItem]];

  // Appearance submenu
  NSMenu *appearanceMenu = [[NSMenu alloc] initWithTitle:@""];

  _themeLightItem = [self menuItemWithTitleKey:@"themeLight"
                                        action:@"themeLight"
                                 keyEquivalent:@""
                                  modifierMask:0];
  _themeDarkItem = [self menuItemWithTitleKey:@"themeDark"
                                       action:@"themeDark"
                                keyEquivalent:@""
                                 modifierMask:0];
  _themeSystemItem = [self menuItemWithTitleKey:@"themeSystem"
                                         action:@"themeSystem"
                                  keyEquivalent:@""
                                   modifierMask:0];
  _themeSystemItem.state = NSControlStateValueOn;

  [appearanceMenu addItem:_themeLightItem];
  [appearanceMenu addItem:_themeDarkItem];
  [appearanceMenu addItem:_themeSystemItem];

  [menu addItem:[self itemWithTitleKey:@"appearance" submenu:appearanceMenu]];

  return menu;
}

- (NSMenu *)buildWindowMenu {
  NSMenu *menu = [[NSMenu alloc] initWithTitle:@""];

  [menu addItem:[self standardItemWithTitleKey:@"minimize" action:@selector(performMiniaturize:) keyEquivalent:@"m"]];
  [menu addItem:[self standardItemWithTitleKey:@"zoom" action:@selector(performZoom:) keyEquivalent:@""]];
  [menu addItem:[NSMenuItem separatorItem]];
  // Reopens the main window after it was closed (AppKit drops a closed window from this menu's
  // window list). Nil-targeted, so the app delegate's showMainWindow: handles it.
  [menu addItem:[[NSMenuItem alloc] initWithTitle:@"Drafto" action:DraftoShowMainWindowSelector() keyEquivalent:@"0"]];
  [menu addItem:[NSMenuItem separatorItem]];
  [menu addItem:[self standardItemWithTitleKey:@"bringAllToFront" action:@selector(arrangeInFront:) keyEquivalent:@""]];

  [NSApp setWindowsMenu:menu];
  return menu;
}

- (NSMenu *)buildHelpMenu {
  NSMenu *menu = [[NSMenu alloc] initWithTitle:@""];

  NSMenuItem *help = [self menuItemWithTitleKey:@"draftoHelp"
                                         action:@"openHelp"
                                  keyEquivalent:@""
                                   modifierMask:0];
  [menu addItem:help];

  [NSApp setHelpMenu:menu];
  return menu;
}

#pragma mark - Exported Methods

// Builds the menu bar on the first call. A later one, on a language change, renames the items in
// place: that keeps the items macOS adds itself, the enabled state and the theme checkmark.
// The argument is a plain NSDictionary: React Native has no converter for one with string values.
RCT_EXPORT_METHOD(setupMenus:(NSDictionary *)titles) {
  dispatch_async(dispatch_get_main_queue(), ^{
    self->_titles = titles;
    if (self->_titledItems) {
      [self->_titledItems enumerateKeysAndObjectsUsingBlock:^(NSString *key, NSMenuItem *item, BOOL *stop) {
        [self applyTitleForKey:key toItem:item];
      }];
      return;
    }
    self->_titledItems = [NSMutableDictionary new];

    NSMenu *mainMenu = [[NSMenu alloc] initWithTitle:@"Main Menu"];

    // App menu
    NSMenuItem *appMenuItem = [[NSMenuItem alloc] initWithTitle:@"Drafto" action:nil keyEquivalent:@""];
    appMenuItem.submenu = [self buildAppMenu];
    [mainMenu addItem:appMenuItem];

    [mainMenu addItem:[self itemWithTitleKey:@"file" submenu:[self buildFileMenu]]];
    [mainMenu addItem:[self itemWithTitleKey:@"edit" submenu:[self buildEditMenu]]];
    [mainMenu addItem:[self itemWithTitleKey:@"view" submenu:[self buildViewMenu]]];
    [mainMenu addItem:[self itemWithTitleKey:@"window" submenu:[self buildWindowMenu]]];
    [mainMenu addItem:[self itemWithTitleKey:@"help" submenu:[self buildHelpMenu]]];

    [NSApp setMainMenu:mainMenu];
  });
}

RCT_EXPORT_METHOD(setEnabledActions:(NSArray<NSString *> *)actions) {
  dispatch_async(dispatch_get_main_queue(), ^{
    self->_enabledActions = [NSSet setWithArray:actions];
  });
}

RCT_EXPORT_METHOD(updateMenuState:(NSDictionary *)state) {
  dispatch_async(dispatch_get_main_queue(), ^{
    if (!self->_themeLightItem) {
      // Menus not yet initialized; skip update
      return;
    }
    NSString *currentTheme = state[@"currentTheme"];
    if (currentTheme) {
      self->_themeLightItem.state = [currentTheme isEqualToString:@"light"] ? NSControlStateValueOn : NSControlStateValueOff;
      self->_themeDarkItem.state = [currentTheme isEqualToString:@"dark"] ? NSControlStateValueOn : NSControlStateValueOff;
      self->_themeSystemItem.state = [currentTheme isEqualToString:@"system"] ? NSControlStateValueOn : NSControlStateValueOff;
    }
  });
}

@end
