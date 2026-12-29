import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Mobile and desktop share the WatermelonDB layer under src/db/ (schema, models,
// migrations, sync) and the editor's WebView, so the dependencies those run on, and
// the TypeScript that compiles them, must be declared identically in both apps. A
// range that is looser in one app lets `pnpm update` or a Dependabot bump move that
// app alone, and the two apps drift apart without an error. watermelondb is the
// sharpest case: its pnpm patch is keyed to an exact version, so an app whose range
// resolves past that version runs it unpatched.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const readJson = (path) => JSON.parse(readFileSync(resolve(root, path), "utf8"));

const MOBILE = "apps/mobile/package.json";
const DESKTOP = "apps/desktop/package.json";

const mobile = readJson(MOBILE);
const desktop = readJson(DESKTOP);
const rootPkg = readJson("package.json");

const depOf = (pkg, name) => pkg.dependencies?.[name] ?? pkg.devDependencies?.[name];

const WATERMELON = "@nozbe/watermelondb";

// Declared with byte-identical strings in both apps.
const LOCKSTEP = [
  WATERMELON,
  "@react-native-community/netinfo",
  "react-native-webview",
  "typescript",
];

// Mirror-critical dependencies the two apps deliberately declare differently, each
// with its reason. Once the two declarations match, the entry belongs in LOCKSTEP.
const DIVERGENT = {
  "react-native-safe-area-context":
    "mobile declares ~5.6.2, the range Expo SDK 55's bundledNativeModules.json expects; " +
    "desktop's pod is 5.8.0 in apps/desktop/macos/Podfile.lock",
};

const lockstepHint =
  "mobile and desktop share src/db/ and the editor: change this dependency in " +
  "apps/mobile/package.json and apps/desktop/package.json together, keeping the two " +
  "declarations in lockstep";

describe("mirror-critical dependencies are declared in lockstep by mobile and desktop", () => {
  for (const name of LOCKSTEP) {
    it(`${name} is declared identically in both apps`, () => {
      const m = depOf(mobile, name);
      const d = depOf(desktop, name);
      assert.ok(m, `${MOBILE} does not declare ${name}`);
      assert.ok(d, `${DESKTOP} does not declare ${name}`);
      assert.equal(
        m,
        d,
        `${name} is "${m}" in ${MOBILE} but "${d}" in ${DESKTOP}: ${lockstepHint}`,
      );
    });
  }
});

describe("watermelondb is pinned to the version its pnpm patch is keyed to", () => {
  const keys = Object.keys(rootPkg.pnpm?.patchedDependencies ?? {}).filter((key) =>
    key.startsWith(`${WATERMELON}@`),
  );

  it("the root package.json has exactly one watermelondb patch key", () => {
    assert.equal(
      keys.length,
      1,
      `expected one ${WATERMELON}@<version> key in pnpm.patchedDependencies, got ${JSON.stringify(keys)}`,
    );
  });

  it("both apps declare exactly the patched version", () => {
    assert.equal(keys.length, 1);
    const patched = keys[0].slice(`${WATERMELON}@`.length);
    assert.match(
      patched,
      /^\d+\.\d+\.\d+$/,
      `the watermelondb patch key must name an exact version, not ${patched}`,
    );
    for (const [path, pkg] of [
      [MOBILE, mobile],
      [DESKTOP, desktop],
    ]) {
      assert.equal(
        depOf(pkg, WATERMELON),
        patched,
        `${path} declares ${WATERMELON} "${depOf(pkg, WATERMELON)}", not the exact ` +
          `${patched} its patch is keyed to: the patch would stop applying to that app ` +
          `alone. ${lockstepHint}`,
      );
    }
  });
});

describe("named divergences stay deliberate", () => {
  for (const [name, reason] of Object.entries(DIVERGENT)) {
    it(`${name} is declared by both apps, with a reason`, () => {
      assert.ok(depOf(mobile, name), `${MOBILE} does not declare ${name}`);
      assert.ok(depOf(desktop, name), `${DESKTOP} does not declare ${name}`);
      assert.ok(reason.trim().length > 0, `${name} has no reason for diverging`);
    });

    it(`${name} still differs between the apps`, () => {
      assert.notEqual(
        depOf(mobile, name),
        depOf(desktop, name),
        `${name} is now declared identically in both apps: move it from DIVERGENT to LOCKSTEP`,
      );
    });
  }

  it("no dependency is in both LOCKSTEP and DIVERGENT", () => {
    const both = LOCKSTEP.filter((name) => Object.hasOwn(DIVERGENT, name));
    assert.deepEqual(both, [], "a dependency is either in lockstep or a named divergence");
  });
});
