import type { ConfigContext, ExpoConfig } from "expo/config";

import appConfig from "../../app.config";
import polishStrings from "../../locales/pl.json";

// iOS permission purpose strings are generated from these plugin options, not from
// a checked-in Info.plist: `apps/mobile/ios` is untracked and every release lane
// runs `expo prebuild --clean`, so the plist is regenerated on every build and a
// hand edit would vanish. App Review guideline 5.1.1(ii) rejects vague strings and
// strings for permissions the app never uses, which is exactly what Expo's
// defaults are ("Allow $(PRODUCT_NAME) to access your camera"). Pin them here so a
// future edit to the plugin list can't quietly reintroduce a rejection.
const PHOTOS_PERMISSION = "Drafto uses your photo library so you can attach images to your notes.";

// app.config.ts reads only `config` (spread) and `process.env`, so the remaining
// ConfigContext fields just have to be present and well-typed.
const config: ExpoConfig = appConfig({
  config: {},
  projectRoot: "apps/mobile",
  staticConfigPath: null,
  packageJsonPath: null,
} satisfies ConfigContext);

function pluginOptions(name: string): Record<string, unknown> {
  const entry = (config.plugins ?? []).find(
    (plugin): plugin is [string, Record<string, unknown>] =>
      Array.isArray(plugin) && plugin[0] === name && typeof plugin[1] === "object",
  );
  if (!entry) {
    throw new Error(`app.config.ts has no configured "${name}" plugin entry`);
  }
  return entry[1];
}

function hasBareEntry(name: string): boolean {
  return (config.plugins ?? []).includes(name);
}

describe("app.config.ts iOS permission purpose strings", () => {
  describe("expo-image-picker", () => {
    it("states the real reason Drafto reads the photo library", () => {
      expect(pluginOptions("expo-image-picker").photosPermission).toBe(PHOTOS_PERMISSION);
    });

    it("removes the camera and microphone permissions the app never asks for", () => {
      // The only picker call is ImagePicker.launchImageLibraryAsync in
      // src/lib/data/attachments.ts. `false` deletes NSCameraUsageDescription /
      // NSMicrophoneUsageDescription on iOS and blocks CAMERA / RECORD_AUDIO in
      // the Android manifest — both platforms, one flag.
      const options = pluginOptions("expo-image-picker");
      expect(options.cameraPermission).toBe(false);
      expect(options.microphonePermission).toBe(false);
    });

    it("is configured, never listed bare", () => {
      // A bare "expo-image-picker" string entry would restore Expo's generic
      // defaults for all three keys.
      expect(hasBareEntry("expo-image-picker")).toBe(false);
    });
  });

  describe("expo-secure-store", () => {
    it("removes the Face ID permission (no biometric-protected keychain items)", () => {
      // No SecureStore call passes `requireAuthentication`, so the Face ID prompt
      // can never appear and NSFaceIDUsageDescription would be a permission string
      // for an unused capability.
      expect(pluginOptions("expo-secure-store").faceIDPermission).toBe(false);
    });

    it("is configured, never listed bare", () => {
      expect(hasBareEntry("expo-secure-store")).toBe(false);
    });
  });

  it("has the photo permission text in Polish", () => {
    expect(config.locales).toEqual({ pl: "./locales/pl.json" });
    expect(Object.keys(polishStrings.ios)).toEqual(["NSPhotoLibraryUsageDescription"]);
  });

  it("declares both languages for the system's per-app language setting", () => {
    expect(pluginOptions("expo-localization").supportedLocales).toEqual({
      ios: ["en", "pl"],
      android: ["en", "pl"],
    });
  });

  it("declares exempt encryption so App Store Connect skips the questionnaire", () => {
    expect(config.ios?.infoPlist?.ITSAppUsesNonExemptEncryption).toBe(false);
  });
});

describe("app.config.ts E2E probes flag", () => {
  const build = () =>
    appConfig({
      config: {},
      projectRoot: "apps/mobile",
      staticConfigPath: null,
      packageJsonPath: null,
    } satisfies ConfigContext);
  const original = process.env.EXPO_PUBLIC_E2E_PROBES;

  afterEach(() => {
    if (original === undefined) delete process.env.EXPO_PUBLIC_E2E_PROBES;
    else process.env.EXPO_PUBLIC_E2E_PROBES = original;
  });

  it("is off unless the build sets EXPO_PUBLIC_E2E_PROBES=1", () => {
    delete process.env.EXPO_PUBLIC_E2E_PROBES;
    expect(build().extra?.e2eProbes).toBe(false);
    process.env.EXPO_PUBLIC_E2E_PROBES = "0";
    expect(build().extra?.e2eProbes).toBe(false);
  });

  it("is on for an E2E build made with EXPO_PUBLIC_E2E_PROBES=1", () => {
    process.env.EXPO_PUBLIC_E2E_PROBES = "1";
    expect(build().extra?.e2eProbes).toBe(true);
  });
});
