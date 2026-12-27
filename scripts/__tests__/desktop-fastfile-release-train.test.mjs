import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The macOS half of the release train's store lanes (apps/desktop/fastlane/Fastfile):
//
//   - `promote require_tag:true` refuses any build without its
//     `desktop@<version>+<build>` release tag (only builds of merged main are
//     tagged; a pre-merge test build never is), checked locally and then on origin.
//   - `promote` ends with a `DRAFTO_RESULT {...}` line the train parses.
//   - `release_status` (read-only) and `phased_release` (pause/resume/complete)
//     report through the same line.
//
// No lane can run against App Store Connect from a test, so the Fastfile is loaded
// whole in a plain Ruby process with the fastlane DSL, the fastlane actions and
// Spaceship::ConnectAPI stubbed, and each lane block is then called directly. Git
// is real: every fixture is a throwaway repository with a bare "origin" next to it.

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const FASTFILE = join(REPO, "apps/desktop/fastlane/Fastfile");
const DESKTOP_PKG = join(REPO, "apps/desktop/package.json");
const VERSION = "0.5.1";

const hasRuby = spawnSync("ruby", ["-v"], { encoding: "utf8" }).status === 0;
const hasGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;

const read = (p) => readFileSync(p, "utf8");

// One lane's body: from `lane :<name> do` to the next `desc ` or `private_lane `.
function laneBody(src, name) {
  const start = src.indexOf(`lane :${name} do`);
  assert.notEqual(start, -1, `no \`lane :${name}\``);
  const rest = src.slice(start + 1);
  const ends = [rest.search(/\n {2}desc "/), rest.search(/\n {2}private_lane /)].filter(
    (i) => i !== -1,
  );
  assert.ok(ends.length > 0, `no lane after ${name}`);
  return src.slice(start, start + 1 + Math.min(...ends));
}

// A top-level `def <name>(...)` up to the first column-0 `end`.
function defBody(src, name) {
  const start = src.search(new RegExp(`^def ${name.replace(/[!?]/g, "\\$&")}\\(`, "m"));
  assert.notEqual(start, -1, `def ${name} not found`);
  const endMatch = /\r?\nend\r?\n/.exec(src.slice(start));
  assert.ok(endMatch, `no column-0 end after def ${name}`);
  return src.slice(start, start + endMatch.index + endMatch[0].length);
}

describe("desktop Fastfile release-train lanes (source)", () => {
  const src = read(FASTFILE);

  it("is valid Ruby", { skip: !hasRuby && "no ruby" }, () => {
    const r = spawnSync("ruby", ["-c", FASTFILE], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Syntax OK/);
  });

  it("apps/desktop/package.json exposes release:status and release:phased", () => {
    const pkg = JSON.parse(read(DESKTOP_PKG));
    assert.equal(pkg.scripts["release:status"], "bundle exec fastlane mac release_status");
    assert.equal(pkg.scripts["release:phased"], "bundle exec fastlane mac phased_release");
    // The existing lanes stay as they are.
    assert.equal(pkg.scripts["release:promote"], "bundle exec fastlane mac promote");
    assert.equal(pkg.scripts["release:beta"], "bundle exec fastlane mac beta");
    assert.equal(pkg.scripts["release:production"], "bundle exec fastlane mac production");
  });

  for (const name of ["promote", "release_status", "phased_release"]) {
    it(`lane :${name} has a desc on the line above it (fastlane lanes lists it)`, () => {
      assert.match(src, new RegExp(`desc "[^"]+"\\r?\\n\\s*lane :${name} do`));
    });
  }

  it("the promote desc documents require_tag and DRAFTO_RESULT", () => {
    const desc = /desc "([^"]+)"\r?\n\s*lane :promote do/.exec(src)[1];
    assert.match(desc, /require_tag: \(false;/);
    assert.match(desc, /desktop@<version>\+<build>/);
    assert.match(desc, /DRAFTO_RESULT/);
  });

  it("promote defaults require_tag to false and checks the tag before App Store Connect", () => {
    const lane = laneBody(src, "promote");
    assert.match(lane, /require_tag = option_bool\(options, :require_tag, false\)/);
    const guardAt = lane.indexOf(
      "assert_promote_tag!(app_version: app_version, build_number: options[:build_number]) if require_tag",
    );
    assert.notEqual(guardAt, -1, "promote does not call assert_promote_tag! under require_tag");
    const apiKeyAt = lane.indexOf("app_store_connect_api_key(");
    assert.ok(guardAt < apiKeyAt, "the tag guard must run before App Store Connect is touched");
    assert.ok(guardAt < lane.indexOf("upload_to_app_store("));
  });

  it("promote prints DRAFTO_RESULT as its last statement, after the success message", () => {
    const lane = laneBody(src, "promote");
    const emitAt = lane.indexOf("emit_drafto_result(");
    assert.notEqual(emitAt, -1);
    assert.ok(lane.lastIndexOf("UI.success(") < emitAt);
    assert.ok(lane.lastIndexOf("UI.message(") < emitAt);
    // Nothing but the call's own arguments and the lane's `end` after it.
    assert.match(
      lane.slice(emitAt),
      /^emit_drafto_result\(\n(?: {6}\w+: [^\n]+\n)+ {6}\*\*\(texts [^\n]+\)\n {4}\)\n {2}end\n?$/,
    );
  });

  for (const name of ["release_status", "phased_release"]) {
    it(`lane :${name} builds, uploads and submits nothing`, () => {
      const lane = laneBody(src, name);
      for (const banned of [
        "upload_to_app_store(",
        "upload_to_testflight",
        "build_mac_app(",
        "cocoapods(",
        "build_and_submit",
        "sh(",
        "comment_released_issues(",
        "git",
      ]) {
        assert.ok(!lane.includes(banned), `${name} must not call ${banned}`);
      }
      assert.match(lane, /asc_platform: "osx"/);
      assert.match(lane, /app_identifier: BUNDLE_ID/);
      assert.match(lane, /release_lane_version\(options\[:version\], package_json_version\)/);
    });
  }

  it("release_status's helpers never write to App Store Connect", () => {
    for (const name of ["appstore_release_status", "find_appstore_version"]) {
      const body = defBody(src, name);
      for (const banned of [
        ".update(",
        "create_",
        "delete!",
        ".pause",
        ".resume",
        ".complete",
        "ensure_version!",
      ]) {
        assert.ok(!body.includes(banned), `${name} must stay read-only: found ${banned}`);
      }
    }
  });

  it("build_and_submit tags with desktop_release_tag, the format the guard checks", () => {
    assert.match(src, /release_tag = desktop_release_tag\(version, new_build_number\)/);
    assert.match(defBody(src, "desktop_release_tag"), /"desktop@#\{version\}\+#\{build\}"/);
  });
});

// ---------------------------------------------------------------------------
// Behaviour: the Fastfile loaded under stubs.
// ---------------------------------------------------------------------------

const HARNESS = String.raw`
require "json"
fastfile, scenario_path, out_path = ARGV
$log = []
$calls = []
$lanes = {}

module FastlaneCore
  class Interface
    class FastlaneError < StandardError; end
  end
end
class FakeUserError < FastlaneCore::Interface::FastlaneError; end

# Like fastlane's UI: every message is printed with a timestamp prefix, so a test
# that checks the last DRAFTO_RESULT line sees realistic surrounding output.
module UI
  %w[message success important].each do |kind|
    define_singleton_method(kind) do |m|
      $log << [kind, m.to_s]
      $stdout.puts("[00:00:00]: #{m}")
    end
  end

  def self.user_error!(m)
    $log << ["user_error", m.to_s]
    raise FakeUserError, m.to_s
  end
end

# The fastlane DSL.
def default_platform(_p); end
def platform(_name)
  yield
end
def desc(_text); end
def lane(name, &block)
  $lanes[name] = block
end
def private_lane(name, &block)
  $lanes[name] = block
end
def sleep(s)
  $log << ["sleep", s]
end

# fastlane actions.
def sh(*args)
  $calls << ["sh", *args]
  ""
end
def app_store_connect_api_key(**_kw)
  $calls << ["api_key"]
  { key_id: "stub" }
end
def latest_testflight_build_number(**kw)
  $calls << ["latest_testflight_build_number", kw[:version], kw[:platform]]
  $latest_build
end
def upload_to_app_store(**kw)
  $calls << ["upload_to_app_store", {
    "build_number" => kw[:build_number], "app_version" => kw[:app_version], "platform" => kw[:platform],
    "submit_for_review" => kw[:submit_for_review], "skip_binary_upload" => kw[:skip_binary_upload]
  }]
  raise $upload_error if $upload_error
end

module Spaceship
  class ConnectAPI
    module Platform
      def self.map(p)
        { "ios" => "IOS", "osx" => "MAC_OS", "IOS" => "IOS", "MAC_OS" => "MAC_OS" }.fetch(p.to_s)
      end
    end

    class App
      def self.find(id)
        $calls << ["App.find", id]
        $app
      end
    end

    class AppStoreVersion
      module ReleaseType
        AFTER_APPROVAL = "AFTER_APPROVAL"
        MANUAL = "MANUAL"
        SCHEDULED = "SCHEDULED"
      end

      def self.get(app_store_version_id:, includes:)
        $calls << ["AppStoreVersion.get", app_store_version_id, includes]
        $detailed
      end
    end

    class AppStoreVersionPhasedRelease
      module PhasedReleaseState
        INACTIVE = "INACTIVE"
        ACTIVE = "ACTIVE"
        PAUSED = "PAUSED"
        COMPLETE = "COMPLETE"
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

FakeBuild = Struct.new(:version, :processing_state, keyword_init: true)
Submission = Struct.new(:id, :state, :platform, :app_store_version_for_review, keyword_init: true)

class FakePhased
  attr_reader :phased_release_state, :current_day_number

  def initialize(state, day = nil)
    @phased_release_state = state
    @current_day_number = day
  end

  { pause: "PAUSED", resume: "ACTIVE", complete: "COMPLETE" }.each do |name, to|
    define_method(name) do
      $calls << ["phased.#{name}"]
      raise $phased_error if $phased_error
      return nil if $phased_returns_nil
      # An answer that still shows the given state, not the target.
      return FakePhased.new($phased_returns_state, @current_day_number) if $phased_returns_state

      FakePhased.new(to, @current_day_number)
    end
  end
end

class FakeVersion
  attr_accessor :id, :version_string, :platform, :app_store_state, :app_version_state, :release_type,
                :build, :app_store_version_phased_release, :created_date

  def initialize(**kw)
    kw.each { |k, v| send("#{k}=", v) }
  end

  def update(attributes:)
    $calls << ["version.update", attributes]
    self
  end

  def create_app_store_version_phased_release(attributes:)
    $calls << ["version.create_phased_release", attributes]
  end
end

class FakeApp
  def get_builds(filter:, includes:)
    $calls << ["get_builds", filter, includes]
    $builds
  end

  def ensure_version!(v, platform:)
    $calls << ["ensure_version!", v, platform]
  end

  def get_edit_app_store_version(platform:)
    $calls << ["get_edit_app_store_version", platform]
    $edit_version
  end

  def get_app_store_versions(filter:, includes:)
    $calls << ["get_app_store_versions", filter, includes]
    raise $versions_error if $versions_error

    $versions
  end

  def get_review_submissions(filter:, includes:)
    $calls << ["get_review_submissions", filter]
    raise $submissions_error if $submissions_error

    $submissions
  end
end

# Defaults: a processed build, an editable version, and a waiting submission.
$app = FakeApp.new
$latest_build = 99
$builds = [FakeBuild.new(version: "112", processing_state: "VALID")]
$versions = []
$lane = :promote
$options = {}
$run = nil

load fastfile

eval(File.read(scenario_path))

$edit_version ||= FakeVersion.new(id: "ver-1", version_string: "0.5.1", platform: "MAC_OS")
$detailed ||= FakeVersion.new(id: "ver-1", app_store_version_phased_release: nil)
$submissions ||= [Submission.new(id: "rs-1", state: "WAITING_FOR_REVIEW", platform: "MAC_OS",
                                 app_store_version_for_review: FakeVersion.new(version_string: "0.5.1", platform: "MAC_OS"))]

outcome = "returned"
error = nil
value = nil
begin
  value = $run ? $run.call : $lanes.fetch($lane).call($options)
rescue FakeUserError => e
  outcome = "user_error"
  error = e.message
rescue StandardError => e
  outcome = "error"
  error = "#{e.class}: #{e.message}"
end
$stdout.flush
File.write(out_path, JSON.generate(outcome: outcome, error: error, value: value, log: $log, calls: $calls))
`;

// The caller's git plumbing variables (a hook's GIT_DIR, …) are cleared, or the
// fixture's init/commit/tag/push, and the Fastfile tag guard run through the
// Ruby harness, would act on the caller's repository instead of the temp repos.
const GIT_ENV = {
  ...process.env,
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

function git(cwd, ...args) {
  const r = spawnSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgSign=false",
      ...args,
    ],
    { cwd, encoding: "utf8", env: GIT_ENV },
  );
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

describe(
  "desktop Fastfile release-train lanes (behaviour)",
  { skip: (!hasRuby && "no ruby") || (!hasGit && "no git") },
  () => {
    let tmp;
    let project; // apps/desktop stand-in: a git work tree with an origin
    let broken; // the same, but its origin cannot be reached
    let harness;
    let home;

    // A project dir laid out like apps/desktop (fastlane/Fastfile + package.json),
    // so the Fastfile's PROJECT_ROOT resolves to it.
    function makeProject(dir) {
      mkdirSync(join(dir, "fastlane"), { recursive: true });
      copyFileSync(FASTFILE, join(dir, "fastlane", "Fastfile"));
      // The Fastfile requires it from the repo's scripts/lib, two levels up.
      const lib = join(dir, "..", "..", "scripts", "lib");
      mkdirSync(lib, { recursive: true });
      copyFileSync(join(REPO, "scripts/lib/store_texts.rb"), join(lib, "store_texts.rb"));
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "@drafto/desktop", version: VERSION }),
      );
    }

    before(() => {
      tmp = mkdtempSync(join(tmpdir(), "desktop-fastfile-train-"));
      home = join(tmp, "home");
      mkdirSync(home);
      harness = join(tmp, "harness.rb");
      writeFileSync(harness, HARNESS);

      const origin = join(tmp, "origin.git");
      git(tmp, "init", "--bare", "-q", origin);
      project = join(tmp, "project", "apps", "desktop");
      mkdirSync(project, { recursive: true });
      git(project, "init", "-q");
      makeProject(project);
      git(project, "add", ".");
      git(project, "commit", "-q", "-m", "init");
      git(project, "remote", "add", "origin", origin);
      git(project, "push", "-q", "origin", "HEAD:refs/heads/main");

      // 112: tagged locally (and on origin).
      git(project, "tag", `desktop@${VERSION}+112`);
      git(project, "push", "-q", "origin", `desktop@${VERSION}+112`);
      // 113: lightweight, on origin only. 117: annotated, on origin only.
      git(project, "tag", `desktop@${VERSION}+113`);
      git(project, "tag", "-a", "-m", "annotated", `desktop@${VERSION}+117`);
      git(project, "push", "-q", "origin", `desktop@${VERSION}+113`, `desktop@${VERSION}+117`);
      git(project, "tag", "-d", `desktop@${VERSION}+113`, `desktop@${VERSION}+117`);
      // 114: only a mobile tag carries this number. 115: another version's tag.
      // 1160: a longer build number that must not satisfy 116.
      git(project, "tag", `mobile@${VERSION}+ios.114`);
      git(project, "tag", "desktop@0.5.0+115");
      git(project, "tag", `desktop@${VERSION}+1160`);
      git(project, "push", "-q", "origin", "--tags");

      broken = join(tmp, "broken", "apps", "desktop");
      mkdirSync(broken, { recursive: true });
      git(broken, "init", "-q");
      makeProject(broken);
      git(broken, "add", ".");
      git(broken, "commit", "-q", "-m", "init");
      git(broken, "remote", "add", "origin", join(tmp, "no-such-origin.git"));
    });

    after(() => {
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    });

    // Runs `scenario` (Ruby that sets $lane / $options / $run and the stubs' data)
    // against the Fastfile copied into `dir`. Returns the outcome plus the lines
    // the lane printed to stdout.
    function run(scenario, dir = project) {
      const scenarioPath = join(tmp, "scenario.rb");
      const outPath = join(tmp, "out.json");
      writeFileSync(scenarioPath, scenario);
      rmSync(outPath, { force: true });
      const r = spawnSync(
        "ruby",
        [harness, join(dir, "fastlane", "Fastfile"), scenarioPath, outPath],
        {
          encoding: "utf8",
          env: { ...GIT_ENV, HOME: home, ASC_API_KEY_ID: "", ASC_API_KEY_P8: "" },
        },
      );
      assert.equal(r.status, 0, `ruby failed: ${r.stderr}\n${r.stdout}`);
      const out = JSON.parse(read(outPath));
      return { ...out, stdout: r.stdout.split("\n").filter((l) => l !== "") };
    }

    // What scripts/lib/release-train.mjs reads: the LAST line starting with "DRAFTO_RESULT ".
    function drafto(stdout) {
      const lines = stdout.filter((l) => l.startsWith("DRAFTO_RESULT "));
      return lines.length ? JSON.parse(lines.at(-1).slice("DRAFTO_RESULT ".length)) : null;
    }

    const called = (calls, name) => calls.filter(([n]) => n === name);

    describe("promote", () => {
      it("without require_tag keeps today's path: newest build, no tag check", () => {
        const r = run(`$lane = :promote; $options = { submit: false }; $latest_build = 99
$builds = [FakeBuild.new(version: "99", processing_state: "VALID")]`);
        assert.equal(r.outcome, "returned", r.error);
        assert.equal(called(r.calls, "latest_testflight_build_number").length, 1);
        assert.deepEqual(drafto(r.stdout), {
          platform: "macos",
          version: VERSION,
          build: "99",
          submitted: false,
          phasedRelease: true,
          automaticRelease: false,
        });
        assert.ok(
          !r.log.some(([, m]) => /Release tag/.test(m)),
          "no tag check without require_tag",
        );
      });

      it("without require_tag an explicit untagged build is still allowed (manual path unchanged)", () => {
        const r = run(`$lane = :promote; $options = { build_number: "4242", submit: false }
$builds = [FakeBuild.new(version: "4242", processing_state: "VALID")]`);
        assert.equal(r.outcome, "returned", r.error);
        assert.equal(drafto(r.stdout).build, "4242");
      });

      it("require_tag:true with a locally tagged build submits it and reports DRAFTO_RESULT last", () => {
        const r = run(`$lane = :promote
$options = { build_number: "112", require_tag: true, submit: true, automatic_release: true, phased_release: true }`);
        assert.equal(r.outcome, "returned", r.error);
        assert.ok(
          r.log.some(
            ([k, m]) => k === "success" && m === `Release tag desktop@${VERSION}+112 found (local)`,
          ),
        );
        assert.equal(
          called(r.calls, "latest_testflight_build_number").length,
          0,
          "never falls back to newest",
        );
        const [upload] = called(r.calls, "upload_to_app_store");
        assert.deepEqual(upload[1], {
          build_number: "112",
          app_version: VERSION,
          platform: "osx",
          submit_for_review: true,
          skip_binary_upload: true,
        });
        // The release settings were applied before the submission.
        const names = r.calls.map(([n]) => n);
        assert.ok(names.indexOf("version.update") < names.indexOf("upload_to_app_store"));
        assert.deepEqual(called(r.calls, "version.update")[0][1], {
          releaseType: "AFTER_APPROVAL",
        });
        assert.equal(called(r.calls, "version.create_phased_release").length, 1);
        // The result is the last thing the lane printed.
        assert.match(r.stdout.at(-1), /^DRAFTO_RESULT /);
        assert.deepEqual(drafto(r.stdout), {
          platform: "macos",
          version: VERSION,
          build: "112",
          submitted: true,
          phasedRelease: true,
          automaticRelease: true,
        });
      });

      // The store texts themselves are tested in store-texts-ruby.test.mjs.
      const withTexts = (save) => `$lane = :promote
$options = { build_number: "112", submit: true, texts: "${"a".repeat(64)}" }
$builds = [FakeBuild.new(version: "112", processing_state: "VALID")]
StoreTexts.define_singleton_method(:load) { |**kw| $calls << ["load", kw[:sha256], kw[:platform], kw[:version]]; { "locales" => {} } }
StoreTexts.define_singleton_method(:apple_save!) { |**kw| $calls << ["save", kw[:version].version_string, kw[:platform]]; ${save} }`;

      it("texts: saves the approved texts to that version before the submission", () => {
        const r = run(withTexts("[]"));
        assert.equal(r.outcome, "returned", r.error);
        assert.deepEqual(called(r.calls, "load")[0], ["load", "a".repeat(64), "macos", VERSION]);
        assert.deepEqual(called(r.calls, "save")[0], ["save", VERSION, "MAC_OS"]);
        const names = r.calls.map(([n]) => n);
        assert.ok(names.indexOf("save") < names.indexOf("upload_to_app_store"));
        assert.equal(drafto(r.stdout).texts, "a".repeat(64));
      });

      it("texts: a refusal submits nothing and reports why", () => {
        const r = run(withTexts('raise StoreTexts::Refused, ["the pl subtitle was changed"]'));
        assert.equal(r.outcome, "user_error");
        assert.equal(called(r.calls, "upload_to_app_store").length, 0);
        assert.deepEqual(drafto(r.stdout), {
          platform: "macos",
          textsRefused: ["the pl subtitle was changed"],
        });
      });

      it('accepts require_tag:"true" as a string, the way a Ruby caller may pass it', () => {
        const r = run(
          `$lane = :promote; $options = { build_number: "112", require_tag: "true", submit: false }`,
        );
        assert.equal(r.outcome, "returned", r.error);
        assert.ok(r.log.some(([, m]) => /Release tag desktop@0\.5\.1\+112 found/.test(m)));
      });

      it("finds a lightweight tag that is only on origin", () => {
        const r =
          run(`$lane = :promote; $options = { build_number: "113", require_tag: true, submit: false }
$builds = [FakeBuild.new(version: "113", processing_state: "VALID")]`);
        assert.equal(r.outcome, "returned", r.error);
        assert.ok(r.log.some(([, m]) => m === `Release tag desktop@${VERSION}+113 found (origin)`));
        assert.equal(drafto(r.stdout).build, "113");
      });

      it("finds an annotated tag that is only on origin", () => {
        const r =
          run(`$lane = :promote; $options = { build_number: "117", require_tag: true, submit: false }
$builds = [FakeBuild.new(version: "117", processing_state: "VALID")]`);
        assert.equal(r.outcome, "returned", r.error);
        assert.ok(r.log.some(([, m]) => m === `Release tag desktop@${VERSION}+117 found (origin)`));
      });

      const refusals = [
        {
          name: "no build_number",
          options: "{ require_tag: true }",
          error: /require_tag:true needs an explicit build_number:/,
        },
        {
          name: "an empty build_number",
          options: '{ require_tag: true, build_number: "  " }',
          error: /needs an explicit build_number:/,
        },
        {
          name: "a non-numeric build_number",
          options: '{ require_tag: true, build_number: "112; rm -rf" }',
          error: /build_number: expected digits/,
        },
        {
          name: "an untagged (pre-merge) build",
          options: '{ require_tag: true, build_number: "200" }',
          error: /No release tag desktop@0\.5\.1\+200 locally or on origin.*pre-merge/,
        },
        {
          name: "a build only a mobile tag carries",
          options: '{ require_tag: true, build_number: "114" }',
          error: /No release tag desktop@0\.5\.1\+114/,
        },
        {
          name: "a build tagged under another version",
          options: '{ require_tag: true, build_number: "115" }',
          error: /No release tag desktop@0\.5\.1\+115/,
        },
        {
          name: "a prefix of a tagged build number",
          options: '{ require_tag: true, build_number: "116" }',
          error: /No release tag desktop@0\.5\.1\+116/,
        },
      ];
      for (const t of refusals) {
        it(`require_tag:true refuses ${t.name}, before App Store Connect is touched`, () => {
          const r = run(`$lane = :promote; $options = ${t.options}.merge(submit: true)`);
          assert.equal(r.outcome, "user_error");
          assert.match(r.error, t.error);
          assert.equal(called(r.calls, "api_key").length, 0);
          assert.equal(called(r.calls, "App.find").length, 0);
          assert.equal(called(r.calls, "upload_to_app_store").length, 0);
          assert.equal(drafto(r.stdout), null, "a refused promote prints no result");
        });
      }

      it("fails closed when origin cannot be asked and the tag is not local", () => {
        const r = run(
          `$lane = :promote; $options = { require_tag: true, build_number: "112", submit: true }`,
          broken,
        );
        assert.equal(r.outcome, "user_error");
        assert.match(r.error, /Could not check origin for release tag desktop@0\.5\.1\+112/);
        assert.equal(called(r.calls, "api_key").length, 0);
        assert.equal(drafto(r.stdout), null);
      });

      it("prints no DRAFTO_RESULT when the submission fails", () => {
        const r =
          run(`$lane = :promote; $options = { build_number: "112", require_tag: true, submit: true }
$upload_error = RuntimeError.new("deliver blew up")`);
        assert.equal(r.outcome, "error");
        assert.match(r.error, /deliver blew up/);
        assert.equal(drafto(r.stdout), null);
      });

      it('reports submitted:"unverified", not true, when the submission lookup fails', () => {
        const r =
          run(`$lane = :promote; $options = { build_number: "112", require_tag: true, submit: true }
$submissions_error = RuntimeError.new("ASC 503")`);
        // deliver returned cleanly, so the lane still succeeds and warns.
        assert.equal(r.outcome, "returned", r.error);
        assert.equal(called(r.calls, "get_review_submissions").length, 4, "polls before giving up");
        assert.ok(
          r.log.some(([k, m]) => k === "important" && /Could not verify .*ASC 503/.test(m)),
        );
        assert.match(r.stdout.at(-1), /^DRAFTO_RESULT /);
        assert.equal(drafto(r.stdout).submitted, "unverified");
      });

      it("prints no DRAFTO_RESULT when App Store Connect shows no submission", () => {
        const r =
          run(`$lane = :promote; $options = { build_number: "112", require_tag: true, submit: true }
$submissions = []`);
        assert.equal(r.outcome, "user_error");
        assert.match(r.error, /was NOT submitted for review/);
        assert.equal(drafto(r.stdout), null);
      });
    });

    describe("release_status", () => {
      const released = `FakeVersion.new(id: "v1", version_string: "0.5.1", platform: "MAC_OS",
  app_store_state: "READY_FOR_SALE", app_version_state: "READY_FOR_DISTRIBUTION", release_type: "AFTER_APPROVAL",
  build: FakeBuild.new(version: "112"), app_store_version_phased_release: FakePhased.new("ACTIVE", 3),
  created_date: "2026-11-20T10:00:00Z")`;

      it("reports a released version with its build and phased release, read-only", () => {
        const r = run(`$lane = :release_status; $options = {}; $versions = [${released}]`);
        assert.equal(r.outcome, "returned", r.error);
        assert.equal(called(r.calls, "api_key").length, 1);
        const [lookup] = called(r.calls, "get_app_store_versions");
        assert.deepEqual(lookup[1], { platform: "MAC_OS", versionString: VERSION });
        assert.equal(lookup[2], "build,appStoreVersionPhasedRelease");
        for (const write of [
          "version.update",
          "ensure_version!",
          "phased.pause",
          "phased.resume",
          "phased.complete",
        ]) {
          assert.equal(called(r.calls, write).length, 0, `release_status must not call ${write}`);
        }
        assert.match(r.stdout.at(-1), /^DRAFTO_RESULT /);
        assert.deepEqual(drafto(r.stdout), {
          platform: "macos",
          version: VERSION,
          appStoreState: "READY_FOR_SALE",
          build: "112",
          phasedRelease: { state: "ACTIVE", currentDayNumber: 3 },
          releaseType: "AFTER_APPROVAL",
          appVersionState: "READY_FOR_DISTRIBUTION",
        });
      });

      it("version: overrides the package.json version", () => {
        const r = run(`$lane = :release_status; $options = { version: "0.6.0" }`);
        assert.equal(r.outcome, "returned", r.error);
        assert.equal(called(r.calls, "get_app_store_versions")[0][1].versionString, "0.6.0");
        assert.equal(drafto(r.stdout).version, "0.6.0");
      });

      it("reports appStoreState null (and every other field null) when there is no such version", () => {
        const r = run(`$lane = :release_status; $options = {}; $versions = []`);
        assert.equal(r.outcome, "returned", r.error);
        assert.deepEqual(drafto(r.stdout), {
          platform: "macos",
          version: VERSION,
          appStoreState: null,
          build: null,
          phasedRelease: null,
          releaseType: null,
          appVersionState: null,
        });
      });

      it("ignores an iOS version even if App Store Connect returns one (shared app record)", () => {
        const r = run(`$lane = :release_status; $options = {}
$versions = [FakeVersion.new(id: "i1", version_string: "0.5.1", platform: "IOS", app_store_state: "READY_FOR_SALE")]`);
        assert.equal(r.outcome, "returned", r.error);
        assert.equal(drafto(r.stdout).appStoreState, null);
      });

      it("ignores a version whose version string differs", () => {
        const r = run(`$lane = :release_status; $options = {}
$versions = [FakeVersion.new(id: "o1", version_string: "0.5.10", platform: "MAC_OS", app_store_state: "READY_FOR_SALE")]`);
        assert.equal(drafto(r.stdout).appStoreState, null);
      });

      it("maps appVersionState onto appStoreState names when appStoreState is absent", () => {
        for (const [versionState, expected] of [
          ["READY_FOR_DISTRIBUTION", "READY_FOR_SALE"],
          ["PROCESSING_FOR_DISTRIBUTION", "PROCESSING_FOR_APP_STORE"],
          ["PENDING_DEVELOPER_RELEASE", "PENDING_DEVELOPER_RELEASE"],
          ["REJECTED", "REJECTED"],
        ]) {
          const r = run(`$lane = :release_status; $options = {}
$versions = [FakeVersion.new(id: "v1", version_string: "0.5.1", platform: "MAC_OS", app_version_state: "${versionState}")]`);
          assert.equal(r.outcome, "returned", r.error);
          assert.equal(drafto(r.stdout).appStoreState, expected, versionState);
          assert.equal(drafto(r.stdout).appVersionState, versionState);
        }
      });

      it("prefers appStoreState when both are present", () => {
        const r = run(`$lane = :release_status; $options = {}
$versions = [FakeVersion.new(id: "v1", version_string: "0.5.1", platform: "MAC_OS",
  app_store_state: "PENDING_DEVELOPER_RELEASE", app_version_state: "READY_FOR_DISTRIBUTION")]`);
        assert.equal(r.outcome, "returned", r.error);
        assert.equal(drafto(r.stdout).appStoreState, "PENDING_DEVELOPER_RELEASE");
        assert.equal(drafto(r.stdout).appVersionState, "READY_FOR_DISTRIBUTION");
      });

      it("picks the newest of several matching versions", () => {
        const r = run(`$lane = :release_status; $options = {}
$versions = [
  FakeVersion.new(id: "old", version_string: "0.5.1", platform: "MAC_OS", app_store_state: "REJECTED", created_date: "2026-11-01T00:00:00Z"),
  FakeVersion.new(id: "new", version_string: "0.5.1", platform: "MAC_OS", app_store_state: "WAITING_FOR_REVIEW", created_date: "2026-11-02T00:00:00Z")
]`);
        assert.equal(drafto(r.stdout).appStoreState, "WAITING_FOR_REVIEW");
      });

      it("reports build and phasedRelease null for a version with neither", () => {
        const r = run(`$lane = :release_status; $options = {}
$versions = [FakeVersion.new(id: "v1", version_string: "0.5.1", platform: "MAC_OS", app_store_state: "PREPARE_FOR_SUBMISSION", release_type: "MANUAL")]`);
        assert.deepEqual(drafto(r.stdout), {
          platform: "macos",
          version: VERSION,
          appStoreState: "PREPARE_FOR_SUBMISSION",
          build: null,
          phasedRelease: null,
          releaseType: "MANUAL",
          appVersionState: null,
        });
      });

      it("reports an INACTIVE phased release with no day number", () => {
        const r = run(`$lane = :release_status; $options = {}
$versions = [FakeVersion.new(id: "v1", version_string: "0.5.1", platform: "MAC_OS", app_store_state: "WAITING_FOR_REVIEW",
  app_store_version_phased_release: FakePhased.new("INACTIVE"))]`);
        assert.deepEqual(drafto(r.stdout).phasedRelease, {
          state: "INACTIVE",
          currentDayNumber: null,
        });
      });

      for (const bad of ["1.2", "v0.5.1", "0.5.1-beta", "0.5.1; echo"]) {
        it(`refuses version: ${JSON.stringify(bad)} before App Store Connect`, () => {
          const r = run(`$lane = :release_status; $options = { version: ${JSON.stringify(bad)} }`);
          assert.equal(r.outcome, "user_error");
          assert.match(r.error, /version: expected x\.y\.z/);
          assert.equal(called(r.calls, "api_key").length, 0);
        });
      }

      it("fails (no result) when the app is not in App Store Connect", () => {
        const r = run(`$lane = :release_status; $options = {}; $app = nil`);
        assert.equal(r.outcome, "user_error");
        assert.match(r.error, /eu\.drafto\.mobile not found in App Store Connect/);
        assert.equal(drafto(r.stdout), null);
      });

      it("fails (no result) when the lookup errors, so 'could not look' never reads as 'no version'", () => {
        const r = run(
          `$lane = :release_status; $options = {}; $versions_error = RuntimeError.new("503")`,
        );
        assert.equal(r.outcome, "error");
        assert.equal(drafto(r.stdout), null);
      });
    });

    describe("phased_release", () => {
      const withPhased = (
        state,
        day = 2,
      ) => `$versions = [FakeVersion.new(id: "v1", version_string: "0.5.1", platform: "MAC_OS",
  app_store_state: "READY_FOR_SALE", app_store_version_phased_release: FakePhased.new("${state}", ${day}))]`;

      const transitions = [
        ["pause", "ACTIVE", "PAUSED"],
        ["resume", "PAUSED", "ACTIVE"],
        ["complete", "ACTIVE", "COMPLETE"],
        ["complete", "PAUSED", "COMPLETE"],
      ];
      for (const [action, from, to] of transitions) {
        it(`${action} moves ${from} → ${to}`, () => {
          const r = run(`$lane = :phased_release; $options = { action: "${action}" }
${withPhased(from)}`);
          assert.equal(r.outcome, "returned", r.error);
          assert.equal(called(r.calls, `phased.${action}`).length, 1);
          const [lookup] = called(r.calls, "get_app_store_versions");
          assert.deepEqual(lookup[1], { platform: "MAC_OS", versionString: VERSION });
          assert.match(r.stdout.at(-1), /^DRAFTO_RESULT /);
          assert.deepEqual(drafto(r.stdout), {
            platform: "macos",
            version: VERSION,
            action,
            previousState: from,
            changed: true,
            phasedRelease: { state: to, currentDayNumber: 2 },
          });
        });
      }

      for (const [action, state] of [
        ["pause", "PAUSED"],
        ["resume", "ACTIVE"],
        ["complete", "COMPLETE"],
      ]) {
        it(`${action} on a phased release already ${state} changes nothing and succeeds`, () => {
          const r = run(`$lane = :phased_release; $options = { action: "${action}" }
${withPhased(state)}`);
          assert.equal(r.outcome, "returned", r.error);
          assert.equal(called(r.calls, `phased.${action}`).length, 0);
          const result = drafto(r.stdout);
          assert.equal(result.changed, false);
          assert.deepEqual(result.phasedRelease, { state, currentDayNumber: 2 });
        });
      }

      for (const [action, state, error] of [
        [
          "pause",
          "INACTIVE",
          /Cannot pause .* it is INACTIVE\. It starts only once the version is released\./,
        ],
        ["resume", "INACTIVE", /Cannot resume .* it is INACTIVE/],
        ["complete", "INACTIVE", /Cannot complete .* it is INACTIVE/],
        ["pause", "COMPLETE", /Cannot pause .* it is COMPLETE\.$/],
        ["resume", "COMPLETE", /Cannot resume .* it is COMPLETE/],
      ]) {
        it(`refuses to ${action} a phased release that is ${state}`, () => {
          const r = run(`$lane = :phased_release; $options = { action: "${action}" }
${withPhased(state)}`);
          assert.equal(r.outcome, "user_error");
          assert.match(r.error, error);
          assert.equal(called(r.calls, `phased.${action}`).length, 0);
          assert.equal(drafto(r.stdout), null);
        });
      }

      it("accepts the action in any case", () => {
        const r = run(`$lane = :phased_release; $options = { action: "PAUSE" }
${withPhased("ACTIVE")}`);
        assert.equal(r.outcome, "returned", r.error);
        assert.equal(drafto(r.stdout).action, "pause");
      });

      it("version: picks the version to act on", () => {
        const r = run(`$lane = :phased_release; $options = { action: "pause", version: "0.4.9" }
$versions = [FakeVersion.new(id: "v1", version_string: "0.4.9", platform: "MAC_OS", app_store_version_phased_release: FakePhased.new("ACTIVE", 5))]`);
        assert.equal(r.outcome, "returned", r.error);
        assert.equal(called(r.calls, "get_app_store_versions")[0][1].versionString, "0.4.9");
        assert.equal(drafto(r.stdout).version, "0.4.9");
      });

      it("requires action:, before App Store Connect is touched", () => {
        const r = run(`$lane = :phased_release; $options = {}`);
        assert.equal(r.outcome, "user_error");
        assert.match(r.error, /action: is required/);
        assert.equal(called(r.calls, "api_key").length, 0);
      });

      it("refuses an unknown action", () => {
        const r = run(`$lane = :phased_release; $options = { action: "stop" }
${withPhased("ACTIVE")}`);
        assert.equal(r.outcome, "user_error");
        assert.match(r.error, /action: expected pause, resume or complete, got "stop"/);
        assert.equal(called(r.calls, "get_app_store_versions").length, 0);
      });

      it("refuses a bad version: before App Store Connect", () => {
        const r = run(`$lane = :phased_release; $options = { action: "pause", version: "latest" }`);
        assert.equal(r.outcome, "user_error");
        assert.match(r.error, /version: expected x\.y\.z/);
        assert.equal(called(r.calls, "api_key").length, 0);
      });

      it("refuses when the version has no phased release", () => {
        const r = run(`$lane = :phased_release; $options = { action: "pause" }
$versions = [FakeVersion.new(id: "v1", version_string: "0.5.1", platform: "MAC_OS", app_store_state: "READY_FOR_SALE")]`);
        assert.equal(r.outcome, "user_error");
        assert.match(r.error, /has no phased release/);
      });

      it("refuses when App Store Connect has no such version", () => {
        const r = run(`$lane = :phased_release; $options = { action: "pause" }; $versions = []`);
        assert.equal(r.outcome, "user_error");
        assert.match(r.error, /No App Store version eu\.drafto\.mobile 0\.5\.1 \(osx\)/);
      });

      it("never acts on the iOS version of the shared app record", () => {
        const r = run(`$lane = :phased_release; $options = { action: "pause" }
$versions = [FakeVersion.new(id: "i1", version_string: "0.5.1", platform: "IOS", app_store_version_phased_release: FakePhased.new("ACTIVE", 2))]`);
        assert.equal(r.outcome, "user_error");
        assert.equal(called(r.calls, "phased.pause").length, 0);
      });

      it("re-reads when the PATCH answers with no model, and fails unless it shows the target", () => {
        // The re-read returns the same ACTIVE phased release: the pause is not confirmed.
        const r = run(`$lane = :phased_release; $options = { action: "pause" }
${withPhased("ACTIVE", 4)}
$phased_returns_nil = true`);
        assert.equal(r.outcome, "user_error");
        assert.match(r.error, /reads ACTIVE, not PAUSED: the change is not confirmed/);
        assert.equal(drafto(r.stdout), null);
        assert.equal(called(r.calls, "get_app_store_versions").length, 2);
      });

      it("fails (no result) when App Store Connect answers with the unchanged state", () => {
        const r = run(`$lane = :phased_release; $options = { action: "pause" }
${withPhased("ACTIVE", 4)}
$phased_returns_state = "ACTIVE"`);
        assert.equal(r.outcome, "user_error");
        assert.match(r.error, /not confirmed/);
        assert.equal(drafto(r.stdout), null);
      });

      it("fails (no result) when the PATCH errors", () => {
        const r = run(`$lane = :phased_release; $options = { action: "pause" }
${withPhased("ACTIVE")}
$phased_error = RuntimeError.new("409 conflict")`);
        assert.equal(r.outcome, "error");
        assert.match(r.error, /409 conflict/);
        assert.equal(drafto(r.stdout), null);
      });
    });

    describe("helpers", () => {
      it("drafto_result_line is DRAFTO_RESULT plus compact JSON", () => {
        const r = run(
          `$run = -> { drafto_result_line(platform: "macos", build: "7", ok: true, none: nil) }`,
        );
        assert.equal(
          r.value,
          'DRAFTO_RESULT {"platform":"macos","build":"7","ok":true,"none":null}',
        );
      });

      it("drafto_result_platform maps osx to macos and anything else to ios", () => {
        const r = run(
          `$run = -> { [drafto_result_platform("osx"), drafto_result_platform("OSX"), drafto_result_platform("ios")] }`,
        );
        assert.deepEqual(r.value, ["macos", "macos", "ios"]);
      });

      it("desktop_release_tag matches the tag build_and_submit pushes", () => {
        const r = run(`$run = -> { desktop_release_tag("0.5.1", 112) }`);
        assert.equal(r.value, "desktop@0.5.1+112");
      });

      it("release_lane_version defaults to the package.json version and trims", () => {
        const r = run(
          `$run = -> { [release_lane_version(nil, "0.5.1"), release_lane_version(" 0.6.0 ", "0.5.1"), release_lane_version("", "1.0.0")] }`,
        );
        assert.deepEqual(r.value, ["0.5.1", "0.6.0", "1.0.0"]);
      });

      it("normalized_app_store_state returns nil when both states are absent", () => {
        const r = run(
          `$run = -> { [normalized_app_store_state(nil, nil), normalized_app_store_state("", "")] }`,
        );
        assert.deepEqual(r.value, [null, null]);
      });

      it("release_tag_location reports local, origin or nil", () => {
        const r = run(
          `$run = -> { %w[112 113 200].map { |b| release_tag_location("desktop@0.5.1+#{b}") } }`,
        );
        assert.deepEqual(r.value, ["local", "origin", null]);
      });
    });
  },
);
