import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The release train's store lanes in apps/mobile/fastlane/Fastfile: the Android
// production promote / rollout / halt / status lanes, and the iOS promote tag
// guard, release_status and phased_release lanes. A Fastfile cannot be loaded
// without fastlane, and none of these lanes may run against a real store from a
// test, so this file pins their shape from the source and runs the top-level
// helpers they call in a plain Ruby process with git, Open3, UI and
// Spaceship::ConnectAPI as needed stubbed. PlayRelease's drivers are covered in
// play-release.test.mjs.

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const FASTFILE = resolve(REPO, "apps/mobile/fastlane/Fastfile");
const PLAY_RELEASE_RB = resolve(REPO, "apps/mobile/fastlane/play_release.rb");
const src = readFileSync(FASTFILE, "utf8");
const HAS_RUBY = spawnSync("ruby", ["-v"], { encoding: "utf8" }).status === 0;

const androidBlock = src.slice(
  src.indexOf("platform :android do"),
  src.indexOf("platform :ios do"),
);
const iosBlock = src.slice(src.indexOf("platform :ios do"));

// A lane's body: from its declaration to the next lane / private_lane / desc.
function laneBody(block, declaration) {
  const start = block.indexOf(declaration);
  assert.notEqual(start, -1, `${declaration} not found`);
  const rest = block.slice(start + declaration.length);
  const next = rest.search(/^\s*(?:desc |lane[ (]|private_lane )/m);
  return block.slice(start, start + declaration.length + (next === -1 ? rest.length : next));
}

// A top-level method: from `def <name>(` at column 0 to the first column-0 `end`.
function extractDef(name) {
  const start = src.search(new RegExp(`^def ${name.replace(/[!?]/g, "\\$&")}\\(`, "m"));
  assert.notEqual(start, -1, `def ${name} not found`);
  const endMatch = /\r?\nend\r?\n/.exec(src.slice(start));
  assert.ok(endMatch, `no column-0 end after def ${name}`);
  return src.slice(start, start + endMatch.index + endMatch[0].length);
}

// A top-level constant: one line, or through its `}.freeze` / `].freeze` line.
function extractConst(name) {
  const m = new RegExp(`^${name} = .*$`, "m").exec(src);
  assert.ok(m, `${name} not found`);
  const close = m[0].endsWith("{") ? "\n}.freeze" : m[0].endsWith("[") ? "\n].freeze" : null;
  if (!close) return m[0];
  const end = src.indexOf(close, m.index);
  assert.notEqual(end, -1, `${name} has no ${close.trim()}`);
  return src.slice(m.index, end + close.length);
}

const UI_STUB = String.raw`
require "json"
$log = []
class FakeUserError < StandardError; end
module UI
  def self.message(m)
    $log << ["message", m]
  end

  def self.success(m)
    $log << ["success", m]
  end

  def self.important(m)
    $log << ["important", m]
  end

  def self.user_error!(m)
    $log << ["user_error", m]
    raise FakeUserError, m
  end
end
# Runs the block: { result:, error:, log: }.
def run
  result = yield
  { result: result, error: nil, log: $log }
rescue FakeUserError => e
  { result: nil, error: e.message, log: $log }
end
`;

function rubyRun(parts, body, env = process.env) {
  const script = [UI_STUB, ...parts, `out = run do\n${body}\nend\nputs JSON.generate(out)`].join(
    "\n",
  );
  const r = spawnSync("ruby", ["-e", script], { encoding: "utf8", env });
  assert.equal(r.status, 0, `ruby failed: ${r.stderr}`);
  const lines = r.stdout.trim().split("\n");
  return { ...JSON.parse(lines.at(-1)), stdout: lines.slice(0, -1) };
}

const kinds = (log, kind) => log.filter(([k]) => k === kind);

describe("mobile package.json release-train scripts", () => {
  const pkg = JSON.parse(readFileSync(resolve(REPO, "apps/mobile/package.json"), "utf8"));

  it("exposes every store lane the train runs", () => {
    assert.deepEqual(
      {
        promote: pkg.scripts["release:promote:android"],
        rollout: pkg.scripts["release:rollout:android"],
        halt: pkg.scripts["release:halt:android"],
        statusAndroid: pkg.scripts["release:status:android"],
        statusIos: pkg.scripts["release:status:ios"],
        phasedIos: pkg.scripts["release:phased:ios"],
      },
      {
        promote: "bundle exec fastlane android promote",
        rollout: "bundle exec fastlane android set_rollout",
        halt: "bundle exec fastlane android halt",
        statusAndroid: "bundle exec fastlane android release_status",
        statusIos: "bundle exec fastlane ios release_status",
        phasedIos: "bundle exec fastlane ios phased_release",
      },
    );
  });

  it("keeps every existing release script", () => {
    for (const [name, cmd] of Object.entries({
      "release:beta:android": "bundle exec fastlane android beta",
      "release:beta:ios": "bundle exec fastlane ios beta",
      "release:alpha:android": "bundle exec fastlane android alpha",
      "release:prod:android": "bundle exec fastlane android production",
      "release:prod:ios": "bundle exec fastlane ios production",
      "release:promote:ios": "bundle exec fastlane ios promote",
      "store:screenshots:upload:ios": "bundle exec fastlane ios upload_screenshots",
    })) {
      assert.equal(pkg.scripts[name], cmd, name);
    }
  });
});

describe("mobile Fastfile Android production lanes (source)", () => {
  const promote = laneBody(androidBlock, "lane(:promote) do |options|");

  it("declares promote, set_rollout, halt and release_status, each with a desc right above", () => {
    for (const lane of [
      /lane\(:promote\) do \|options\|/,
      /lane :set_rollout do \|options\|/,
      /lane :halt do \|options\|/,
      /lane :release_status do/,
    ]) {
      // `fastlane lanes` only lists a lane when a desc immediately precedes it.
      assert.match(androidBlock, new RegExp(`desc "[^"]+"\\r?\\n\\s*${lane.source}`), lane.source);
    }
  });

  it("keeps the iOS promote the first `lane :promote do` (the App Store promote tests anchor on it)", () => {
    const first = src.indexOf("lane :promote do");
    assert.ok(
      first > src.indexOf("platform :ios do"),
      "the first `lane :promote do` must be the iOS lane",
    );
  });

  it("promote checks the release tag before anything reaches Play, and requires it by default", () => {
    assert.match(promote, /if option_bool\(options, :require_tag, true\)/);
    const guard = promote.indexOf("assert_release_tag!(");
    const play = promote.indexOf("play_production(");
    assert.ok(
      guard !== -1 && play !== -1 && guard < play,
      "the tag guard must run before the Play call",
    );
    assert.match(promote, /glob: PlayRelease\.android_tag_glob\(code\)/);
    assert.match(
      promote,
      /accept: ->\(name\) \{ PlayRelease\.android_release_tag\?\(name, code\) \}/,
    );
    assert.match(promote, /PLAY_PROMOTE_DEFAULT_ROLLOUT/);
    assert.match(src, /^PLAY_PROMOTE_DEFAULT_ROLLOUT = "0\.2"$/m);
    assert.match(promote, /dry_run = option_bool\(options, :dry_run, false\)/);
  });

  it("the production lanes never build, upload, write notes, tag or announce", () => {
    const lanes = androidBlock.slice(
      androidBlock.indexOf("lane(:promote)"),
      androidBlock.indexOf("private_lane :build_and_submit"),
    );
    for (const forbidden of [
      "upload_to_play_store(",
      "gradle(",
      "prebuild",
      "build_and_submit",
      "android_set_version_code(",
      "post_release_notes(",
      "comment_released_issues(",
      "comment_intest_build(",
      "tag_release(",
    ]) {
      assert.ok(!lanes.includes(forbidden), `found ${forbidden} in the production lanes`);
    }
  });

  it("each lane ends by printing its DRAFTO_RESULT line", () => {
    for (const decl of [
      "lane(:promote) do |options|",
      "lane :set_rollout do |options|",
      "lane :halt do |options|",
      "lane :release_status do",
    ]) {
      const body = laneBody(androidBlock, decl).trimEnd();
      assert.match(body, /emit_drafto_result\([^\n]*\)\r?\n\s*end$/, decl);
    }
  });

  it("set_rollout resumes a halted release only on an explicit resume:", () => {
    const body = laneBody(androidBlock, "lane :set_rollout do |options|");
    assert.match(body, /resume: option_bool\(options, :resume, false\)/);
  });

  it("play_production builds the Supply client the way fastlane's own track action does", () => {
    const fn = extractDef("play_production");
    assert.match(fn, /Supply::Options\.available_options\.select/);
    assert.match(fn, /Supply::Client\.make_from_config\(params: Supply\.config\)/);
    assert.match(fn, /rescue PlayRelease::Refused, ArgumentError => e\r?\n\s*UI\.user_error!/);
    const allowlist = /%i\[([\s\S]*?)\]\.freeze/
      .exec(extractConst("PLAY_CLIENT_OPTIONS"))[1]
      .trim()
      .split(/\s+/);
    for (const key of [
      "changes_not_sent_for_review",
      "rescue_changes_not_sent_for_review",
      "json_key",
      "timeout",
    ]) {
      assert.ok(allowlist.includes(key), `PLAY_CLIENT_OPTIONS lacks ${key}`);
    }
    assert.match(
      extractConst("PLAY_COMMIT_POLICY"),
      /\{ changes_not_sent_for_review: false, rescue_changes_not_sent_for_review: false \}\.freeze/,
    );
    assert.match(fn, /\*\*PLAY_COMMIT_POLICY \}/);
  });
});

describe("mobile Fastfile iOS release-train lanes (source)", () => {
  const promote = laneBody(iosBlock, "lane :promote do |options|");

  it("promote's tag guard is opt-in and runs before App Store Connect is touched", () => {
    assert.match(promote, /if option_bool\(options, :require_tag, false\)/);
    const guard = promote.indexOf("assert_release_tag!(");
    assert.ok(guard !== -1, "no tag guard");
    assert.ok(
      guard < promote.indexOf("app_store_connect_api_key("),
      "guard must precede the ASC login",
    );
    assert.ok(
      guard < promote.indexOf("resolve_promote_build_number("),
      "guard must precede the build lookup",
    );
    assert.match(promote, /unless requested\.match\?\(\/\\A\\d\+\\z\/\)\r?\n\s*UI\.user_error!/);
    assert.match(
      promote,
      /ios_release_tag_name\(app_version: app_version, build_number: requested\)/,
    );
    assert.match(promote, /accept: ->\(name\) \{ name == release_tag \}/);
  });

  it("promote prints its DRAFTO_RESULT last, with the spec's keys", () => {
    const body = promote.slice(0, promote.lastIndexOf("end"));
    const emit = body.lastIndexOf("emit_drafto_result(");
    assert.ok(
      emit > body.lastIndexOf("UI.success("),
      "the result line must follow the success message",
    );
    assert.ok(emit > body.lastIndexOf("assert_submitted_for_review!("));
    const call = body.slice(emit);
    for (const key of [
      '"platform" => "ios"',
      '"version" => app_version',
      '"build" => build_number.to_s',
      '"submitted" => submitted',
      '"phasedRelease" => phased_release',
      '"automaticRelease" => automatic_release',
    ]) {
      assert.ok(call.includes(key), `missing ${key}`);
    }
  });

  it("promote reports submitted from the verification, not from the submit: option", () => {
    assert.match(promote, /submitted = false\r?\n\s*if submit\r?\n/);
    assert.match(
      promote,
      /verified = assert_submitted_for_review!\([^)]*\)\r?\n\s*submitted = verified \? true : "unverified"/,
    );
  });

  it("promote keeps its defaults: submit true, phased true, automatic false", () => {
    assert.match(promote, /submit = option_bool\(options, :submit, true\)/);
    assert.match(promote, /phased_release = option_bool\(options, :phased_release, true\)/);
    assert.match(promote, /automatic_release = option_bool\(options, :automatic_release, false\)/);
  });

  it("release_status and phased_release sit after build_and_submit, with descs", () => {
    const build = iosBlock.indexOf("private_lane :build_and_submit");
    for (const decl of ["lane :release_status do |options|", "lane :phased_release do |options|"]) {
      const at = iosBlock.indexOf(decl);
      assert.ok(at > build, `${decl} must follow build_and_submit`);
      assert.match(
        iosBlock,
        new RegExp(`desc "[^"]+"\\r?\\n\\s*${decl.replace(/[|()]/g, "\\$&")}`),
      );
    }
  });

  it("release_status and phased_release never upload, submit or tag", () => {
    const lanes = iosBlock.slice(iosBlock.indexOf("lane :release_status do"));
    for (const forbidden of [
      "upload_to_app_store(",
      "build_app(",
      "tag_release(",
      "comment_released_issues(",
    ]) {
      assert.ok(!lanes.includes(forbidden), `found ${forbidden}`);
    }
    assert.match(
      laneBody(iosBlock, "lane :release_status do |options|"),
      /emit_drafto_result\(payload\)/,
    );
    assert.match(
      laneBody(iosBlock, "lane :phased_release do |options|"),
      /emit_drafto_result\(\s*change_phased_release!\(/,
    );
  });

  it("the ConnectAPI calls are spaceship's real ones", () => {
    const find = extractDef("find_app_store_version");
    assert.match(
      find,
      /app\.get_app_store_versions\(\s*filter: \{ platform: platform, versionString: app_version \}/,
    );
    assert.match(extractConst("APP_STORE_STATUS_INCLUDES"), /"build,appStoreVersionPhasedRelease"/);
    assert.match(extractDef("change_phased_release!"), /phased\.public_send\(action\)/);
    assert.match(extractConst("PHASED_RELEASE_ACTIONS"), /%w\[pause resume complete\]/);
  });

  it("the Fastfile and play_release.rb pass ruby -c", { skip: !HAS_RUBY && "no ruby" }, () => {
    for (const p of [FASTFILE, PLAY_RELEASE_RB]) {
      const r = spawnSync("ruby", ["-c", p], { encoding: "utf8" });
      assert.equal(r.status, 0, `${p}: ${r.stderr}`);
    }
  });
});

describe("DRAFTO_RESULT line (behaviour)", { skip: !HAS_RUBY && "no ruby" }, () => {
  it("prints one raw line: the prefix, then compact JSON", () => {
    const out = rubyRun(
      [
        extractConst("DRAFTO_RESULT_PREFIX"),
        extractDef("drafto_result_line"),
        extractDef("emit_drafto_result"),
      ],
      `emit_drafto_result("platform" => "android", "versionCode" => 95, "rollout" => 0.2, "status" => "inProgress")`,
    );
    assert.equal(
      out.result,
      'DRAFTO_RESULT {"platform":"android","versionCode":95,"rollout":0.2,"status":"inProgress"}',
    );
    assert.deepEqual(out.stdout, [out.result]);
    assert.ok(out.stdout[0].startsWith("DRAFTO_RESULT {"), "no timestamp prefix");
    assert.deepEqual(JSON.parse(out.stdout[0].slice("DRAFTO_RESULT ".length)), {
      platform: "android",
      versionCode: 95,
      rollout: 0.2,
      status: "inProgress",
    });
  });
});

// The tag guard against real git: an origin (bare) repository and a clone, the
// way a build root fetches from GitHub.
// Git with the developer's global and system config shut out (signing, hooks,
// url rewrites), as in desktop-fastfile-release-train.test.mjs.
const GIT_ENV = {
  ...process.env,
  // A git hook (or a caller) can export these; inherited, they'd point the
  // fixture's commit/tag/push at the real repository and its origin.
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

describe("release tag guard (behaviour, real git)", { skip: !HAS_RUBY && "no ruby" }, () => {
  let root;
  let origin;
  let clone;
  const git = (cwd, ...args) => {
    const r = spawnSync(
      "git",
      [
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "tag.gpgSign=false",
        ...args,
      ],
      { cwd, encoding: "utf8", env: GIT_ENV },
    );
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };

  before(() => {
    root = mkdtempSync(join(tmpdir(), "drafto-train-tag-"));
    origin = join(root, "origin.git");
    clone = join(root, "clone");
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(root, "clone", "-q", origin, clone);
    git(clone, "commit", "-q", "--allow-empty", "-m", "merged main");
    git(clone, "push", "-q", "origin", "main");
    // Pushed by another checkout (a factory build root): only origin has them.
    const other = join(root, "other");
    git(root, "clone", "-q", origin, other);
    for (const t of [
      "mobile@1.7.0+android.95",
      "mobile@1.7.0+ios.81",
      "mobile-alpha@1.7.0+android.97",
      "mobile@1.7.0+android.990",
    ]) {
      git(other, "tag", t);
      git(other, "push", "-q", "origin", t);
    }
  });

  after(() => root && rmSync(root, { recursive: true, force: true }));

  const guard = (projectRoot, call) =>
    rubyRun(
      [
        `require "open3"`,
        `require ${JSON.stringify(PLAY_RELEASE_RB)}`,
        `PROJECT_ROOT = ${JSON.stringify(projectRoot)}`,
        extractDef("release_tags_matching"),
        extractDef("assert_release_tag!"),
        extractDef("ios_release_tag_name"),
      ],
      call,
      GIT_ENV,
    );

  const android = (code) =>
    `assert_release_tag!(glob: PlayRelease.android_tag_glob(${code}), what: "Android version code ${code}",
                        accept: ->(name) { PlayRelease.android_release_tag?(name, ${code}) })`;
  const ios = (build) => `
    tag = ios_release_tag_name(app_version: "1.7.0", build_number: "${build}")
    assert_release_tag!(glob: tag, what: "iOS build ${build}", accept: ->(name) { name == tag })`;

  it("finds a tag only origin had, after fetching tags", () => {
    const out = guard(clone, android(95));
    assert.equal(out.error, null);
    assert.equal(out.result, "mobile@1.7.0+android.95");
    assert.match(kinds(out.log, "message")[0][1], /mobile@1\.7\.0\+android\.95 found/);
    assert.match(git(clone, "tag", "--list"), /mobile@1\.7\.0\+android\.95/);
  });

  it("refuses an untagged (pre-merge) version code", () => {
    const out = guard(clone, android(96));
    assert.match(
      out.error,
      /^Refusing to promote Android version code 96: no release tag mobile@\*\+android\.96/,
    );
    assert.match(out.error, /pre-merge \(In Test\) build never is/);
    assert.match(out.error, /require_tag:false/);
  });

  it("a closed-testing tag does not make a code a release candidate", () => {
    const out = guard(clone, android(97));
    assert.match(out.error, /no release tag mobile@\*\+android\.97/);
  });

  it("a longer code ending in the same digits does not count", () => {
    const out = guard(clone, android(99));
    assert.match(out.error, /no release tag/);
  });

  it("iOS: the exact mobile@<version>+ios.<build> tag passes, another build is refused", () => {
    assert.equal(guard(clone, ios(81)).result, "mobile@1.7.0+ios.81");
    assert.match(guard(clone, ios(82)).error, /no release tag mobile@1\.7\.0\+ios\.82/);
  });

  it("a failed fetch warns and still trusts a local tag", () => {
    const offline = join(root, "offline");
    git(root, "clone", "-q", origin, offline);
    git(offline, "fetch", "-q", "--tags", "origin");
    git(offline, "remote", "set-url", "origin", join(root, "missing.git"));
    const out = guard(offline, android(95));
    assert.equal(out.result, "mobile@1.7.0+android.95");
    assert.match(kinds(out.log, "important")[0][1], /git fetch --tags origin failed/);
  });

  it("with no origin at all and no local tag, it refuses", () => {
    const lonely = join(root, "lonely");
    // --no-tags: a plain clone would copy origin's tags.
    git(root, "clone", "-q", "--no-tags", origin, lonely);
    git(lonely, "remote", "set-url", "origin", join(root, "missing.git"));
    const out = guard(lonely, android(95));
    assert.match(out.error, /no release tag/);
  });
});

// assert_submitted_for_review! against a stubbed Spaceship::ConnectAPI: what
// promote's DRAFTO_RESULT `submitted` is derived from.
describe("App Store review submission check (behaviour)", { skip: !HAS_RUBY && "no ruby" }, () => {
  const STUB = String.raw`
def sleep(_s); end
module Spaceship
  module ConnectAPI
    module Platform
      def self.map(p)
        { "ios" => "IOS", "osx" => "MAC_OS" }.fetch(p)
      end
    end
    class App
      def self.find(_id)
        $app
      end
    end
    class ReviewSubmission
      module ReviewSubmissionState
        WAITING_FOR_REVIEW = "WAITING_FOR_REVIEW"
        IN_REVIEW = "IN_REVIEW"
        UNRESOLVED_ISSUES = "UNRESOLVED_ISSUES"
      end
    end
    class ReviewSubmissionItem
      def self.all(**_kw)
        []
      end
    end
  end
end
Ver = Struct.new(:version_string, :platform)
Sub = Struct.new(:id, :state, :platform, :app_store_version_for_review)
class FakeApp
  def initialize(subs, error = nil)
    @subs = subs
    @error = error
  end

  def get_review_submissions(filter:, includes:)
    raise @error if @error

    @subs
  end
end
`;
  const check = (app) =>
    rubyRun(
      [
        STUB,
        `$app = ${app}`,
        extractDef("review_submission_for_version"),
        extractDef("assert_submitted_for_review!"),
      ],
      `assert_submitted_for_review!(asc_platform: "ios", app_identifier: "eu.drafto.mobile", app_version: "1.8.0")`,
    );

  it("returns true when App Store Connect shows the version waiting for review", () => {
    const out = check(
      `FakeApp.new([Sub.new("rs-1", "WAITING_FOR_REVIEW", "IOS", Ver.new("1.8.0", "IOS"))])`,
    );
    assert.equal(out.error, null);
    assert.equal(out.result, true);
  });

  it("returns false (unverified), and warns, when the lookup fails", () => {
    const out = check(`FakeApp.new([], RuntimeError.new("ASC 503"))`);
    assert.equal(out.error, null);
    assert.equal(out.result, false);
    assert.match(kinds(out.log, "important")[0][1], /Could not verify .*ASC 503/);
  });

  it("returns false (unverified) when App Store Connect returns no app", () => {
    const out = check(`nil`);
    assert.equal(out.error, null);
    assert.equal(out.result, false);
  });

  it("fails when App Store Connect answers with no submission for the version", () => {
    const out = check(
      `FakeApp.new([Sub.new("rs-0", "UNRESOLVED_ISSUES", "IOS", Ver.new("1.8.0", "IOS"))])`,
    );
    assert.match(out.error, /was NOT submitted for review/);
  });
});

// The ls-remote fallback, with Open3 stubbed: fetch fails, the local list is
// empty, origin answers.
describe(
  "release tag guard: ls-remote fallback (behaviour)",
  { skip: !HAS_RUBY && "no ruby" },
  () => {
    const OPEN3_STUB = String.raw`
Status = Struct.new(:ok) do
  def success?
    ok
  end
end
module Open3
  def self.capture2e(*args)
    $log << ["capture2e", args]
    ["fatal: unable to access", Status.new(false)]
  end

  def self.capture2(*args)
    $log << ["capture2", args]
    return ["", Status.new(true)] if args[1] == "tag"

    [$ls_remote, Status.new($ls_ok)]
  end
end
$ls_ok = true
`;
    const run = (lsRemote, ok, code = 95) =>
      rubyRun(
        [
          OPEN3_STUB,
          `$ls_remote = ${JSON.stringify(lsRemote)}`,
          `$ls_ok = ${ok}`,
          `require ${JSON.stringify(PLAY_RELEASE_RB)}`,
          `PROJECT_ROOT = ${JSON.stringify(tmpdir())}`,
          extractDef("release_tags_matching"),
          extractDef("assert_release_tag!"),
        ],
        `assert_release_tag!(glob: PlayRelease.android_tag_glob(${code}), what: "code ${code}",
                          accept: ->(name) { PlayRelease.android_release_tag?(name, ${code}) })`,
      );

    it("reads origin's tag list, peeled refs included, when nothing matches locally", () => {
      const out = run(
        "abc\trefs/tags/mobile@1.7.0+android.95\nabc\trefs/tags/mobile@1.7.0+android.95^{}\n",
        true,
      );
      assert.equal(out.error, null);
      assert.equal(out.result, "mobile@1.7.0+android.95");
      const calls = out.log.filter(([k]) => k.startsWith("capture"));
      assert.deepEqual(
        calls.map(([, args]) => args),
        [
          ["git", "fetch", "--tags", "--quiet", "origin"],
          ["git", "tag", "--list", "mobile@*+android.95"],
          ["git", "ls-remote", "--tags", "origin", "mobile@*+android.95"],
        ],
      );
    });

    it("origin listing only a closed-testing tag is a refusal", () => {
      assert.match(
        run("abc\trefs/tags/mobile-alpha@1.7.0+android.95\n", true).error,
        /no release tag/,
      );
    });

    it("a failed ls-remote is a refusal, never a pass", () => {
      assert.match(run("abc\trefs/tags/mobile@1.7.0+android.95\n", false).error, /no release tag/);
    });
  },
);

// App Store status and phased release, against a stubbed Spaceship::ConnectAPI.
describe(
  "App Store release status and phased release (behaviour)",
  { skip: !HAS_RUBY && "no ruby" },
  () => {
    const SPACESHIP_STUB = String.raw`
module Spaceship
  module ConnectAPI
    module Platform
      def self.map(p)
        { "ios" => "IOS", "osx" => "MAC_OS" }.fetch(p)
      end
    end
    class App
      def self.find(app_identifier)
        $log << ["find", app_identifier]
        $app
      end
    end
  end
end
Build = Struct.new(:version)
class Phased
  attr_reader :phased_release_state, :current_day_number

  # answer: :self answers with the target state, nil with no model, :stale
  # with the unchanged state.
  def initialize(state, day, answer: :self)
    @phased_release_state = state
    @current_day_number = day
    @answer = answer
  end

  %w[pause resume complete].each do |action|
    define_method(action) do
      $log << ["phased", action]
      next nil if @answer.nil?
      next Phased.new(@phased_release_state, @current_day_number) if @answer == :stale

      { "pause" => "PAUSED", "resume" => "ACTIVE", "complete" => "COMPLETE" }.then do |to|
        Phased.new(to.fetch(action), @current_day_number)
      end
    end
  end
end
Version = Struct.new(:version_string, :platform, :app_store_state, :app_version_state, :build,
                     :app_store_version_phased_release, :release_type, keyword_init: true)
class FakeApp
  # reread: what App Store Connect answers on the second and later reads (default: the same as the first).
  def initialize(versions, reread = nil)
    @versions = versions
    @reread = reread
    @reads = 0
  end

  def get_app_store_versions(filter:, includes:)
    $log << ["versions", filter, includes]
    raise @versions if @versions.is_a?(String)

    @reads += 1
    @reads > 1 && !@reread.nil? ? @reread : @versions
  end
end
def ver(state: "READY_FOR_SALE", vstate: "READY_FOR_DISTRIBUTION", version: "1.8.0", platform: "IOS", build: "92",
        phased: nil, release_type: "AFTER_APPROVAL")
  Version.new(version_string: version, platform: platform, app_store_state: state, app_version_state: vstate,
              build: build && Build.new(build), app_store_version_phased_release: phased, release_type: release_type)
end
def package_json_version
  "1.8.0"
end
`;
    const parts = () => [
      SPACESHIP_STUB,
      extractConst("APP_STORE_STATUS_INCLUDES"),
      extractConst("APP_VERSION_STATE_AS_APP_STORE_STATE"),
      extractConst("PHASED_RELEASE_ACTIONS"),
      extractConst("PHASED_RELEASE_TARGETS"),
      extractDef("release_version_option"),
      extractDef("find_app_store_version"),
      extractDef("app_store_state_of"),
      extractDef("phased_release_summary"),
      extractDef("app_store_release_payload"),
      extractDef("app_store_release_status"),
      extractDef("phased_release_step"),
      extractDef("change_phased_release!"),
    ];
    const status = (versions, version = "1.8.0") =>
      rubyRun(
        [...parts(), `$app = ${versions === null ? "nil" : `FakeApp.new(${versions})`}`],
        `app_store_release_status(asc_platform: "ios", app_identifier: "eu.drafto.mobile", app_version: "${version}",
                                platform_label: "ios")`,
      );
    const phased = (versions, action, reread) =>
      rubyRun(
        [...parts(), `$app = FakeApp.new(${versions}${reread ? `, ${reread}` : ""})`],
        `change_phased_release!(asc_platform: "ios", app_identifier: "eu.drafto.mobile", app_version: "1.8.0",
                              action: "${action}", platform_label: "ios")`,
      );

    it("release_status: a released version with an active phased release", () => {
      const out = status(`[ver(phased: Phased.new("ACTIVE", 3))]`);
      assert.equal(out.error, null);
      assert.deepEqual(out.result, {
        platform: "ios",
        version: "1.8.0",
        appStoreState: "READY_FOR_SALE",
        appVersionState: "READY_FOR_DISTRIBUTION",
        build: "92",
        phasedRelease: { state: "ACTIVE", currentDayNumber: 3 },
        releaseType: "AFTER_APPROVAL",
      });
      const [, filter, includes] = kinds(out.log, "versions")[0];
      assert.deepEqual(filter, { platform: "IOS", versionString: "1.8.0" });
      assert.equal(includes, "build,appStoreVersionPhasedRelease");
    });

    it("release_status: picks this version on this platform, never another", () => {
      const out = status(
        `[ver(version: "1.7.0", state: "READY_FOR_SALE"), ver(platform: "MAC_OS", state: "READY_FOR_SALE"),
        ver(state: "WAITING_FOR_REVIEW", vstate: "WAITING_FOR_REVIEW", build: "93")]`,
      );
      assert.equal(out.result.appStoreState, "WAITING_FOR_REVIEW");
      assert.equal(out.result.build, "93");
    });

    it("release_status: no such version gives appStoreState null", () => {
      const out = status(`[]`);
      assert.equal(out.error, null);
      assert.deepEqual(out.result, {
        platform: "ios",
        version: "1.8.0",
        appStoreState: null,
        appVersionState: null,
        build: null,
        phasedRelease: null,
        releaseType: null,
      });
      assert.match(kinds(out.log, "important")[0][1], /No ios App Store version 1\.8\.0/);
    });

    it("release_status: no build and no phased release are null", () => {
      const out = status(
        `[ver(state: "PREPARE_FOR_SUBMISSION", vstate: "PREPARE_FOR_SUBMISSION", build: nil, release_type: "MANUAL")]`,
      );
      assert.equal(out.result.build, null);
      assert.equal(out.result.phasedRelease, null);
      assert.equal(out.result.releaseType, "MANUAL");
    });

    it("release_status: falls back to appVersionState when appStoreState is gone", () => {
      const states = (vstate) =>
        status(`[ver(state: nil, vstate: ${vstate})]`).result.appStoreState;
      assert.equal(states(`"READY_FOR_DISTRIBUTION"`), "READY_FOR_SALE");
      assert.equal(states(`"PROCESSING_FOR_DISTRIBUTION"`), "PROCESSING_FOR_APP_STORE");
      assert.equal(states(`"PENDING_DEVELOPER_RELEASE"`), "PENDING_DEVELOPER_RELEASE");
      assert.equal(states(`nil`), null);
    });

    it("release_status: an app App Store Connect does not know is an error, and so is a failed lookup", () => {
      assert.match(status(null).error, /eu\.drafto\.mobile not found in App Store Connect/);
      const r = spawnSync(
        "ruby",
        [
          "-e",
          [
            UI_STUB,
            ...parts(),
            `$app = FakeApp.new("503")`,
            `app_store_release_status(asc_platform: "ios", app_identifier: "x", app_version: "1.8.0", platform_label: "ios")`,
          ].join("\n"),
        ],
        { encoding: "utf8" },
      );
      assert.notEqual(r.status, 0, "a failed lookup must fail the lane, not report a state");
      assert.match(r.stderr, /503/);
    });

    it("release_version_option: package.json by default, x.y.z only", () => {
      const opt = (options) => rubyRun(parts(), `release_version_option(${options})`);
      assert.equal(opt(`{}`).result, "1.8.0");
      assert.equal(opt(`{ version: " 1.9.0 " }`).result, "1.9.0");
      assert.equal(opt(`{ version: "" }`).result, "1.8.0");
      for (const bad of [`"1.8"`, `"latest"`, `"1.8.0-beta"`, `"v1.8.0"`]) {
        assert.match(opt(`{ version: ${bad} }`).error, /^version: expected x\.y\.z/, bad);
      }
    });

    it("phased_release_step: the transition table", () => {
      const out = rubyRun(
        parts(),
        `
      %w[pause resume complete].flat_map do |action|
        %w[INACTIVE ACTIVE PAUSED COMPLETE].map do |state|
          r = begin
            phased_release_step(action, state).to_s
          rescue FakeUserError => e
            "error: #{e.message}"
          end
          ["#{action} #{state}", r]
        end
      end.to_h`,
      );
      const t = out.result;
      assert.equal(t["pause ACTIVE"], "change");
      assert.equal(t["pause PAUSED"], "noop");
      assert.match(t["pause INACTIVE"], /^error: .*it starts only once the version is released/);
      assert.match(t["pause COMPLETE"], /^error: Cannot pause .*only ACTIVE can be/);
      assert.equal(t["resume PAUSED"], "change");
      assert.equal(t["resume ACTIVE"], "noop");
      assert.match(t["resume INACTIVE"], /^error: /);
      assert.match(t["resume COMPLETE"], /^error: /);
      assert.equal(t["complete ACTIVE"], "change");
      assert.equal(t["complete PAUSED"], "change");
      assert.equal(t["complete COMPLETE"], "noop");
      assert.match(t["complete INACTIVE"], /^error: /);
      assert.match(
        rubyRun(parts(), `phased_release_step("stop", "ACTIVE")`).error,
        /^action: expected one of pause, resume, complete/,
      );
    });

    it("phased_release pause: calls App Store Connect and reports the new state", () => {
      const out = phased(`[ver(phased: Phased.new("ACTIVE", 2))]`, "pause");
      assert.equal(out.error, null);
      assert.deepEqual(kinds(out.log, "phased"), [["phased", "pause"]]);
      assert.equal(out.result.action, "pause");
      assert.equal(out.result.changed, true);
      assert.equal(out.result.previousState, "ACTIVE");
      assert.deepEqual(out.result.phasedRelease, { state: "PAUSED", currentDayNumber: 2 });
      assert.equal(out.result.appStoreState, "READY_FOR_SALE");
      assert.match(kinds(out.log, "success")[0][1], /ACTIVE → PAUSED/);
    });

    it("phased_release resume when already active: no call, changed false", () => {
      const out = phased(`[ver(phased: Phased.new("ACTIVE", 4))]`, "resume");
      assert.equal(out.error, null);
      assert.deepEqual(kinds(out.log, "phased"), []);
      assert.equal(out.result.changed, false);
      assert.deepEqual(out.result.phasedRelease, { state: "ACTIVE", currentDayNumber: 4 });
    });

    it("phased_release refuses a missing version, a version without phasing, and an INACTIVE pause", () => {
      assert.match(phased(`[]`, "pause").error, /No ios App Store version 1\.8\.0/);
      assert.match(
        phased(`[ver]`, "pause").error,
        /has no phased release — every user gets it at once/,
      );
      const inactive = phased(`[ver(phased: Phased.new("INACTIVE", nil))]`, "pause");
      assert.match(inactive.error, /it starts only once the version is released/);
      assert.deepEqual(kinds(inactive.log, "phased"), []);
    });

    it("phased_release reports the re-read state when the PATCH answers with no model", () => {
      const out = phased(
        `[ver(phased: Phased.new("PAUSED", 5, answer: nil))]`,
        "complete",
        `[ver(phased: Phased.new("COMPLETE", 5))]`,
      );
      assert.equal(out.error, null);
      assert.equal(kinds(out.log, "versions").length, 2);
      assert.equal(out.result.changed, true);
      assert.equal(out.result.previousState, "PAUSED");
      assert.deepEqual(out.result.phasedRelease, { state: "COMPLETE", currentDayNumber: 5 });
    });

    it("phased_release fails when the re-read still shows the old state", () => {
      // The PATCH was accepted, but App Store Connect does not read the target
      // state, so the lane never claims it.
      const out = phased(`[ver(phased: Phased.new("PAUSED", 5, answer: nil))]`, "complete");
      assert.match(
        out.error,
        /accepted the complete .* reads "PAUSED", not COMPLETE: the change is not confirmed/,
      );
      assert.equal(kinds(out.log, "versions").length, 2);
      assert.deepEqual(kinds(out.log, "phased"), [["phased", "complete"]]);
      assert.deepEqual(kinds(out.log, "success"), []);
      assert.equal(out.result, null);
    });

    it("phased_release fails when the PATCH answers with no model and the version can't be re-read", () => {
      const out = phased(`[ver(phased: Phased.new("PAUSED", 5, answer: nil))]`, "complete", `[]`);
      assert.match(out.error, /accepted the complete but the phased release could not be re-read/);
    });

    it("phased_release fails when the PATCH answers with the unchanged state", () => {
      const out = phased(`[ver(phased: Phased.new("ACTIVE", 2, answer: :stale))]`, "pause");
      assert.match(out.error, /reads "ACTIVE", not PAUSED: the change is not confirmed/);
      assert.deepEqual(kinds(out.log, "success"), []);
      assert.equal(out.result, null);
    });
  },
);
