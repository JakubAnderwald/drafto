import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The iOS SDK floor in apps/mobile/fastlane/Fastfile (ADR-0119): every iOS
// build must come from the iOS 27.1 SDK or later, so the app fills the iPhone
// Duo's inner display and the version can carry the "Made for iPhone Duo"
// label. A Fastfile can't be loaded without fastlane, so this pins the lane's
// shape from the source and runs the helpers in a plain Ruby process with
// Open3 (xcrun) and UI stubbed.

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const src = readFileSync(resolve(REPO, "apps/mobile/fastlane/Fastfile"), "utf8");
const HAS_RUBY = spawnSync("ruby", ["-v"], { encoding: "utf8" }).status === 0;

const iosBlock = src.slice(src.indexOf("platform :ios do"));

// A top-level method: from `def <name>` at column 0 to the first column-0 `end`.
function extractDef(name) {
  const start = src.search(new RegExp(`^def ${name.replace(/[!?]/g, "\\$&")}(?:\\(|$)`, "m"));
  assert.notEqual(start, -1, `def ${name} not found`);
  const endMatch = /\r?\nend\r?\n/.exec(src.slice(start));
  assert.ok(endMatch, `no column-0 end after def ${name}`);
  return src.slice(start, start + endMatch.index + endMatch[0].length);
}

function extractConst(name) {
  const m = new RegExp(`^${name} = .*$`, "m").exec(src);
  assert.ok(m, `${name} not found`);
  return m[0];
}

// Runs assert_ios_sdk! with xcrun answering `xcrunOut` (exit 0) or failing
// (`xcrunOut` null), and returns what it logged and raised.
function runAssert(xcrunOut, { raiseOnSpawn = false } = {}) {
  const ruby = String.raw`
require "json"
$log = []
class FakeUserError < StandardError; end
module UI
  def self.message(m) = $log << ["message", m]
  def self.user_error!(m)
    $log << ["user_error", m]
    raise FakeUserError, m
  end
end
FakeStatus = Struct.new(:ok) do
  def success? = ok
end
module Open3
  def self.capture2(*args)
    $log << ["xcrun", args]
    raise Errno::ENOENT, "xcrun" if ${raiseOnSpawn ? "true" : "false"}
    out = ${xcrunOut === null ? "nil" : JSON.stringify(xcrunOut)}
    out.nil? ? ["xcrun: error: SDK \"iphoneos\" cannot be located\n", FakeStatus.new(false)] : [out, FakeStatus.new(true)]
  end
end
${extractConst("MIN_IOS_SDK")}
${extractDef("ios_sdk_version")}
${extractDef("ios_sdk_at_least?")}
${extractDef("assert_ios_sdk!")}
result = begin
  { "returned" => assert_ios_sdk! }
rescue FakeUserError => e
  { "error" => e.message }
end
puts JSON.generate(result.merge("log" => $log))
`;
  const run = spawnSync("ruby", ["-e", ruby], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split("\n").pop());
}

describe("iOS SDK floor", () => {
  it("is 27.1", () => {
    assert.equal(extractConst("MIN_IOS_SDK"), 'MIN_IOS_SDK = "27.1"');
  });

  it("reads xcrun's stdout only, so a warning on stderr can't become the version", () => {
    const def = extractDef("ios_sdk_version");
    assert.match(def, /Open3\.capture2\("xcrun"/);
    assert.doesNotMatch(def, /capture2e|capture3/);
  });

  it("is the first step of the iOS build_and_submit lane, before prebuild", () => {
    const start = iosBlock.indexOf("private_lane :build_and_submit do |options|");
    assert.notEqual(start, -1);
    const body = iosBlock.slice(start);
    const firstStatement = body
      .split("\n")
      .slice(1)
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("#"));
    assert.equal(firstStatement, "assert_ios_sdk!");
    assert.ok(body.indexOf("assert_ios_sdk!") < body.indexOf('"expo", "prebuild"'));
  });

  it("is not on the Android build lane", () => {
    const androidBlock = src.slice(
      src.indexOf("platform :android do"),
      src.indexOf("platform :ios do"),
    );
    assert.ok(!androidBlock.includes("assert_ios_sdk!"));
  });

  for (const version of ["27.1", "27.2", "27.10", "28.0"]) {
    it(`passes the ${version} SDK`, { skip: !HAS_RUBY }, () => {
      const out = runAssert(`${version}\n`);
      assert.equal(out.returned, version);
      assert.deepEqual(out.log[0], ["xcrun", ["xcrun", "--sdk", "iphoneos", "--show-sdk-version"]]);
      assert.deepEqual(out.log.at(-1), ["message", `iOS SDK ${version} (needs 27.1+)`]);
    });
  }

  for (const version of ["26.4", "27.0", "27"]) {
    it(`stops on the ${version} SDK, naming it and the fix`, { skip: !HAS_RUBY }, () => {
      const out = runAssert(`${version}\n`);
      assert.match(
        out.error,
        new RegExp(`iOS ${version.replace(".", "\\.")} SDK; iOS builds need 27\\.1 or later`),
      );
      assert.match(out.error, /Install Xcode 27\.1 or later/);
      assert.match(out.error, /builds-and-releases\.md/);
    });
  }

  it("stops when xcrun can't find the SDK", { skip: !HAS_RUBY }, () => {
    const out = runAssert(null);
    assert.match(out.error, /^Could not read the iOS SDK version/);
  });

  it("stops when xcrun isn't installed", { skip: !HAS_RUBY }, () => {
    const out = runAssert("27.2\n", { raiseOnSpawn: true });
    assert.match(out.error, /^Could not read the iOS SDK version/);
  });

  it("stops on output that isn't a version", { skip: !HAS_RUBY }, () => {
    const out = runAssert("27.2 beta\n");
    assert.match(out.error, /iOS 27\.2 beta SDK; iOS builds need 27\.1 or later/);
  });
});
