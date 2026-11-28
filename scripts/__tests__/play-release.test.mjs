import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PLAY_TRACKS,
  parseArgs,
  resolvePlayTrack,
} from "../../apps/mobile/scripts/post-release-notes.mjs";

// Google Play closed testing (the "alpha" track) next to the internal-track beta
// and production. PrimeTestLab 11035 asked for builds on the closed-testing
// channel; the Android lanes only knew internal and production, and computed
// the next version code from the target track alone — internal was at 87 while
// alpha held 82, so an alpha build would have reused code 83.

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const read = (p) => readFileSync(resolve(REPO, p), "utf8");
const PLAY_RELEASE_RB = resolve(REPO, "apps/mobile/fastlane/play_release.rb");
const HAS_RUBY = spawnSync("ruby", ["-v"], { encoding: "utf8" }).status === 0;

// Runs a Ruby snippet with PlayRelease loaded and parses the JSON it prints.
function ruby(snippet) {
  const r = spawnSync("ruby", ["-rjson", "-e", `require ARGV[0]\n${snippet}`, PLAY_RELEASE_RB], {
    encoding: "utf8",
  });
  assert.equal(r.status, 0, `ruby failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

describe(
  "PlayRelease (apps/mobile/fastlane/play_release.rb)",
  { skip: !HAS_RUBY && "no ruby" },
  () => {
    it("PrimeTestLab 11035 release: the next version code is one above the highest on ANY track", () => {
      const out = ruby(`
      codes = { "internal" => [87, 86], "alpha" => [82], "beta" => [], "production" => [80] }
      puts JSON.generate(PlayRelease.next_version_code(codes))
    `);
      assert.equal(out, 88);
    });

    it("PrimeTestLab 11035 release: an empty track (fastlane returns []) adds nothing", () => {
      const out = ruby(`
      codes = PlayRelease.collect_version_codes do |track|
        { "internal" => [87], "alpha" => ["82"], "beta" => [], "production" => [80] }.fetch(track)
      end
      puts JSON.generate(codes: codes, next: PlayRelease.next_version_code(codes))
    `);
      assert.deepEqual(out.codes, { internal: [87], alpha: [82], beta: [], production: [80] });
      assert.equal(out.next, 88);
    });

    it("PrimeTestLab 11035 release: stops when any track's lookup fails, naming the track", () => {
      // fastlane already maps Play's 404 trackEmpty / "Track not found" to [], so
      // a raise is a real failure. Treating that track as empty could reuse its
      // highest code, which Play only rejects at upload, after the whole build.
      const out = ruby(`
      begin
        PlayRelease.collect_version_codes do |track|
          raise "503 Service Unavailable" if track == "internal"
          { "alpha" => [82], "beta" => [], "production" => [80] }.fetch(track)
        end
        puts JSON.generate("no error")
      rescue PlayRelease::TrackUnreadable => e
        puts JSON.generate(e.message)
      end
    `);
      assert.match(out, /Google Play track 'internal' \(503 Service Unavailable\)/);
    });

    it("fastlane 2.242: a NoMethodError, nil.flat_map included, stops the lane like any other error", () => {
      // fastlane 2.242.0 returns [] itself for a track that exists with no
      // releases (2.232.2 raised `undefined method 'flat_map' for nil` there),
      // so the lane no longer special-cases that error: every raise is a
      // TrackUnreadable.
      const out = ruby(`
      failures = { "beta" => -> { nil.flat_map(&:version_codes) }, "alpha" => -> { nil.version_codes } }
      messages = failures.map do |bad, fail|
        PlayRelease.collect_version_codes { |track| track == bad ? fail.call : [] }
        "no error"
      rescue PlayRelease::TrackUnreadable => e
        e.message
      end
      puts JSON.generate(messages)
    `);
      assert.match(out[0], /Google Play track 'beta'/);
      assert.match(out[1], /Google Play track 'alpha'/);
    });

    it("PlayRelease no longer carries the fastlane 2.232 release-less-track workaround", () => {
      const out = ruby(`puts JSON.generate(PlayRelease.respond_to?(:release_less_track?))`);
      assert.equal(out, false);
    });

    it("PrimeTestLab 11035 release: asks every Play track, internal through production", () => {
      const out = ruby(`
      asked = []
      PlayRelease.collect_version_codes { |track| asked << track; [] }
      puts JSON.generate(asked)
    `);
      assert.deepEqual(out, ["internal", "alpha", "beta", "production"]);
      assert.deepEqual(out, PLAY_TRACKS, "post-release-notes.mjs must know the same tracks");
    });

    it("PrimeTestLab 11035 release: starts at 1 for an app with no uploads anywhere", () => {
      const out = ruby(`
      codes = PlayRelease.collect_version_codes { |_track| [] }
      puts JSON.generate(PlayRelease.next_version_code(codes))
    `);
      assert.equal(out, 1);
    });

    it("PrimeTestLab 11035 release: labels each track for the customer-facing comments", () => {
      const out = ruby(`
      puts JSON.generate(%w[internal alpha beta production].map { |t| PlayRelease.track_label(t, 88) })
    `);
      assert.deepEqual(out, [
        "Google Play internal track (build 88)",
        "Google Play closed testing (build 88)",
        "Google Play open testing (build 88)",
        "Google Play (build 88)",
      ]);
    });

    it("PrimeTestLab 11035 release: closed testing does not announce 'Now live' to support reporters", () => {
      const out = ruby(`
      puts JSON.generate(%w[internal alpha production].map { |t| PlayRelease.announces_release?(t) })
    `);
      assert.deepEqual(out, [true, false, true]);
    });

    it("PrimeTestLab 11035 release: closed testing tags under its own prefix, outside mobile@*", () => {
      const out = ruby(`
      puts JSON.generate(%w[internal alpha beta production].map { |t| PlayRelease.tag_prefix(t) })
    `);
      assert.deepEqual(out, ["mobile@", "mobile-alpha@", "mobile-beta@", "mobile@"]);
      // The notes generator lists `mobile@*`, and the "Now live" walk
      // (comment-released-issues.mjs) `mobile@*+<platform>.*`, then `mobile@*`.
      for (const prefix of ["mobile-alpha@", "mobile-beta@"]) {
        assert.ok(!prefix.startsWith("mobile@"), `${prefix} would match mobile@*`);
      }
    });

    it("PrimeTestLab 11035 release: closed-testing notes start from its own release, else the shared one", () => {
      const out = ruby(`
      puts JSON.generate(%w[internal alpha].map { |t| PlayRelease.notes_tag_globs(t) })
    `);
      assert.deepEqual(out, [["mobile@*"], ["mobile-alpha@*", "mobile@*"]]);
    });

    it("PrimeTestLab 11035 release: never writes generated notes onto the production listing", () => {
      const out = ruby(`
      puts JSON.generate(%w[internal alpha beta production].map { |t| PlayRelease.posts_release_notes?(t) })
    `);
      assert.deepEqual(out, [true, true, true, false]);
    });
  },
);

describe("mobile Fastfile alpha lane", () => {
  const src = read("apps/mobile/fastlane/Fastfile");
  const androidStart = src.indexOf("platform :android do");
  const iosStart = src.indexOf("platform :ios do");
  const android = src.slice(androidStart, iosStart);
  const buildAndSubmit = android.slice(android.indexOf("private_lane :build_and_submit"));

  it("PrimeTestLab 11035 release: declares a documented alpha lane that uploads to the alpha track", () => {
    // `fastlane lanes` only lists a lane when a desc immediately precedes it.
    assert.match(
      android,
      /desc "[^"]*closed testing[^"]*"\r?\n\s*lane :alpha do\r?\n\s*build_and_submit\(track: "alpha"\)/,
    );
  });

  it("PrimeTestLab 11035 release: loads the PlayRelease helpers", () => {
    assert.match(src, /^require File\.expand_path\("play_release\.rb", __dir__\)$/m);
  });

  it("PrimeTestLab 11035 release: computes the version code across all tracks, not the target track", () => {
    assert.match(buildAndSubmit, /next_code = next_play_version_code/);
    // PrimeTestLab 11035 CodeRabbit: read after prebuild (another lane can upload the
    // same code until this one does, so the read is as late as it can be) but before
    // Gradle, so an unreadable track never costs a Gradle bundle.
    const readAt = buildAndSubmit.indexOf("next_code = next_play_version_code");
    assert.ok(
      buildAndSubmit.indexOf('"expo", "prebuild"') < readAt,
      "the version code must be read after expo prebuild",
    );
    assert.ok(
      readAt < buildAndSubmit.indexOf("android_set_version_code(") &&
        readAt < buildAndSubmit.indexOf('task: "bundle"'),
      "the version code must be read before it is applied and before the Gradle build",
    );
    assert.match(src, /rescue PlayRelease::TrackUnreadable => e\r?\n\s*UI\.user_error!/);
    assert.ok(
      !/google_play_track_version_codes\(/.test(buildAndSubmit),
      "build_and_submit must not read one track's codes directly",
    );
    assert.match(src, /PlayRelease\.collect_version_codes do \|track\|/);
  });

  it("PrimeTestLab 11035 release: posts the notes to the track it uploaded to, never production", () => {
    const gate = buildAndSubmit.indexOf("if PlayRelease.posts_release_notes?(track)");
    const post = buildAndSubmit.indexOf("post_release_notes(");
    assert.ok(gate !== -1 && gate < post, "post_release_notes is not gated on the track");
    assert.match(
      buildAndSubmit,
      /post_release_notes\(\s*platform: "android", max_chars: 500, track: track, tag_globs: PlayRelease\.notes_tag_globs\(track\)\s*\)/,
    );
    assert.match(src, /cmd \+= \["--track", track\.to_s\]/);
    assert.match(src, /gen \+= \["--tag-glob", glob\]/);
  });

  it("PrimeTestLab 11035 release: gates the 'Now live' comment on the track but still tags", () => {
    const gate = buildAndSubmit.indexOf("if PlayRelease.announces_release?(track)");
    const comment = buildAndSubmit.indexOf("comment_released_issues(");
    const tag = buildAndSubmit.indexOf("tag_release(");
    assert.ok(gate !== -1, "comment_released_issues is not gated on the track");
    assert.ok(gate < comment, "the gate must come before the comment");
    assert.ok(tag > comment, "every Android lane must still tag its release");
    assert.match(buildAndSubmit, /track_label = PlayRelease\.track_label\(track, next_code\)/);
    assert.match(
      buildAndSubmit,
      /tag_release\(platform: "android", build: next_code, prefix: PlayRelease\.tag_prefix\(track\)\)/,
    );
    assert.match(
      src,
      /release_tag = "#\{prefix\}#\{package_json_version\}\+#\{platform\}\.#\{build\}"/,
    );
  });

  it("PrimeTestLab 11035 release: exposes the lane as pnpm release:alpha:android", () => {
    const pkg = JSON.parse(read("apps/mobile/package.json"));
    assert.equal(pkg.scripts["release:alpha:android"], "bundle exec fastlane android alpha");
  });

  it(
    "PrimeTestLab 11035 release: the Fastfile passes ruby -c",
    { skip: !HAS_RUBY && "no ruby" },
    () => {
      for (const p of ["apps/mobile/fastlane/Fastfile", PLAY_RELEASE_RB]) {
        const r = spawnSync("ruby", ["-c", resolve(REPO, p)], { encoding: "utf8" });
        assert.equal(r.status, 0, `${p}: ${r.stderr}`);
      }
    },
  );
});

describe("post-release-notes.mjs Play track", () => {
  it("PrimeTestLab 11035 release: parses --track", () => {
    assert.equal(
      parseArgs(["--platform", "android", "--notes", "x", "--track", "alpha"]).track,
      "alpha",
    );
    assert.equal(parseArgs(["--platform", "android", "--notes", "x"]).track, "");
  });

  it("PrimeTestLab 11035 release: --track wins, then GOOGLE_PLAY_TRACK, then internal", () => {
    assert.equal(resolvePlayTrack("alpha", { GOOGLE_PLAY_TRACK: "production" }), "alpha");
    assert.equal(resolvePlayTrack("", { GOOGLE_PLAY_TRACK: "production" }), "production");
    assert.equal(resolvePlayTrack("", {}), "internal");
  });

  it("PrimeTestLab 11035 release: rejects a track name Play would not recognise", () => {
    assert.throws(() => resolvePlayTrack("closed-testing", {}), /Unknown Google Play track/);
  });
});

// An alpha build usually ships a commit that the iOS TestFlight and Play
// internal lanes already tagged. The generator used to step back exactly one
// tag from HEAD, so with two tags on HEAD it took the second — also HEAD — and
// produced an empty range and no notes.
describe("generate-release-notes.sh (mobile) — several tags on HEAD", () => {
  let d;
  const script = resolve(REPO, "apps/mobile/scripts/generate-release-notes.sh");
  const g = (...args) => {
    const r = spawnSync("git", args, { cwd: d, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  const c = (msg) => {
    mkdirSync(join(d, "apps/mobile"), { recursive: true });
    writeFileSync(join(d, "apps/mobile/f.txt"), msg);
    g("add", "-A");
    g("commit", "-m", msg, "--no-verify");
  };

  before(() => {
    d = mkdtempSync(join(tmpdir(), "drafto-relnotes-alpha-"));
    g("init", "-q", "-b", "main");
    g("config", "user.email", "t@example.com");
    g("config", "user.name", "T");
    c("fix: shipped in the previous release");
    g("tag", "mobile@1.6.0+android.87");
    c("feat: the change this release ships");
    g("tag", "mobile@1.7.0+ios.60");
    g("tag", "mobile@1.7.0+android.88");
  });

  after(() => d && rmSync(d, { recursive: true, force: true }));

  it("PrimeTestLab 11035 release: anchors on the newest tag that is not on HEAD", () => {
    const r = spawnSync("bash", [script], { cwd: d, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /the change this release ships/);
    assert.ok(!/shipped in the previous release/.test(r.stdout), r.stdout);
  });
});

// A closed-testing (alpha) build tags `mobile-alpha@…`. Internal-track and
// TestFlight testers never got that commit, so their next notes must still start
// from the last `mobile@` release; the alpha notes start from the last alpha.
describe("generate-release-notes.sh (mobile) — closed-testing tags", () => {
  let d;
  const script = resolve(REPO, "apps/mobile/scripts/generate-release-notes.sh");
  const g = (...args) => {
    const r = spawnSync("git", args, { cwd: d, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  // Commit dates one minute apart: creatordate on a lightweight tag is the
  // commit date, and same-second commits would tie.
  let minute = 0;
  const c = (msg) => {
    mkdirSync(join(d, "apps/mobile"), { recursive: true });
    writeFileSync(join(d, "apps/mobile/f.txt"), msg);
    g("add", "-A");
    minute += 1;
    const date = `2026-11-01T10:${String(minute).padStart(2, "0")}:00Z`;
    const r = spawnSync("git", ["commit", "-m", msg, "--no-verify"], {
      cwd: d,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    assert.equal(r.status, 0, r.stderr);
  };
  const notes = (...globs) => {
    const args = [script, "--max-chars", "4000"];
    for (const glob of globs) args.push("--tag-glob", glob);
    const r = spawnSync("bash", args, { cwd: d, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };

  before(() => {
    d = mkdtempSync(join(tmpdir(), "drafto-relnotes-closed-"));
    g("init", "-q", "-b", "main");
    g("config", "user.email", "t@example.com");
    g("config", "user.name", "T");
    c("fix: shipped to internal as build 87");
    g("tag", "mobile@1.6.0+android.87");
    c("fix: the PrimeTestLab batch");
    g("tag", "mobile-alpha@1.7.0+android.88");
    c("feat: after the alpha build");
  });

  after(() => d && rmSync(d, { recursive: true, force: true }));

  it("PrimeTestLab 11035 release: internal / TestFlight notes ignore an alpha-only tag", () => {
    const out = notes();
    assert.match(out, /the PrimeTestLab batch/, `alpha-only commits dropped:\n${out}`);
    assert.match(out, /after the alpha build/);
    assert.ok(!/shipped to internal as build 87/.test(out), out);
  });

  it("PrimeTestLab 11035 release: the next alpha's notes start from the last alpha", () => {
    const out = notes("mobile-alpha@*", "mobile@*");
    assert.match(out, /after the alpha build/);
    assert.ok(!/the PrimeTestLab batch/.test(out), out);
  });

  it("PrimeTestLab 11035 release: the first alpha falls back to the newest shared release", () => {
    g("tag", "-d", "mobile-alpha@1.7.0+android.88");
    try {
      const out = notes("mobile-alpha@*", "mobile@*");
      assert.match(out, /the PrimeTestLab batch/);
      assert.ok(!/shipped to internal as build 87/.test(out), out);
    } finally {
      g("tag", "mobile-alpha@1.7.0+android.88", "HEAD~1");
    }
  });
});

describe("mobile Fastfile 'Now live' hook", () => {
  const src = read("apps/mobile/fastlane/Fastfile");

  it("starts the walk at this platform's last release tag", () => {
    const start = src.indexOf("def comment_released_issues(");
    const end = src.indexOf("def package_json_version");
    assert.notEqual(start, -1, "comment_released_issues helper not found");
    assert.ok(end > start, "def package_json_version must follow the helper");
    const helper = src.slice(start, end);
    assert.match(helper, /"--tag-prefix", "mobile@",/);
    assert.match(helper, /"--tag-glob", "mobile@\*\+#\{platform\}\.\*",/);
    // Both callers name their platform, which is what the glob interpolates.
    // That git's glob keeps closed-testing tags (mobile-alpha@…) out is pinned
    // against a real repository in comment-released-issues.test.mjs.
    assert.match(src, /comment_released_issues\(platform: "android",/);
    assert.match(src, /comment_released_issues\(platform: "ios",/);
  });
});

// --- Production promote / staged rollout (release train) ----------------------
//
// The Android `promote`, `set_rollout`, `halt` and `release_status` lanes put a
// bundle Play already holds on the production track and walk its staged rollout.
// Their logic lives in PlayRelease so it runs here against a fake Supply client:
// no fastlane, no Play account, nothing leaves this machine.

// A fake Supply::Client (the methods the drivers call) plus the android-publisher
// TrackRelease / Track shapes, as Structs. Version codes are strings, as the Play
// API returns them.
const FAKE_PLAY = String.raw`
Rel = Struct.new(:version_codes, :status, :user_fraction, :name, keyword_init: true)
Trk = Struct.new(:track, :releases, keyword_init: true)
BUILD_RELEASE = ->(**attrs) { $calls << ["build_release", attrs]; Rel.new(**attrs) }
BUILD_TRACK = ->(**attrs) { $calls << ["build_track", attrs[:track]]; Trk.new(**attrs) }
LOG = ->(m) { $calls << ["log", m] }
$calls = []
class FakePlay
  def initialize(bundles: [], production: nil, fail: {})
    @bundles = bundles
    @production = production
    @fail = fail
  end

  def hit(name, *args)
    $calls << [name, *args]
    raise @fail[name] if @fail[name]
  end

  def begin_edit(package_name:)
    hit("begin_edit", package_name)
  end

  def aab_version_codes
    hit("aab_version_codes")
    @bundles
  end

  def tracks(*names)
    hit("tracks", *names)
    @production ? [@production] : []
  end

  def update_track(name, track)
    hit("update_track", name, track.track, track.releases.map(&:to_h))
  end

  def validate_current_edit!
    hit("validate")
  end

  def commit_current_edit!
    hit("commit")
  end

  def abort_current_edit
    hit("abort")
  end
end
def prod(*releases)
  Trk.new(track: "production", releases: releases)
end
def rel(codes, status, fraction = nil, name = nil)
  Rel.new(version_codes: Array(codes).map(&:to_s), status: status, user_fraction: fraction, name: name)
end
# Runs the block, returning { result:, error:, calls: } — error is "<Class>: <message>".
def run
  result = yield
  { result: result, error: nil, calls: $calls }
rescue StandardError => e
  { result: nil, error: "#{e.class}: #{e.message}", calls: $calls }
end
`;

function play(snippet) {
  return ruby(`${FAKE_PLAY}\nout = run do\n${snippet}\nend\nputs JSON.generate(out)`);
}

const names = (calls) => calls.map(([name]) => name).filter((n) => n !== "log");
const writes = (calls) => calls.filter(([name]) => name === "update_track");

describe("PlayRelease production helpers (release train)", { skip: !HAS_RUBY && "no ruby" }, () => {
  it("parse_rollout accepts fractions in (0, 1] and refuses everything else", () => {
    const out = ruby(`
      ok = ["0.2", ".5", "1", "1.0", " 0.25 ", 0.75, 1].map { |r| PlayRelease.parse_rollout(r) }
      bad = ["0", "0.0", "1.01", "20", "-0.2", "abc", "", nil, "1e-1", "0x1", 0, 1.5, Float::NAN, "0.2.1"].map do |r|
        PlayRelease.parse_rollout(r)
        "accepted"
      rescue ArgumentError => e
        e.message
      end
      puts JSON.generate(ok: ok, bad: bad)
    `);
    assert.deepEqual(out.ok, [0.2, 0.5, 1, 1, 0.25, 0.75, 1]);
    assert.equal(out.bad.length, 14);
    for (const message of out.bad) assert.match(message, /^rollout: expected a fraction/);
  });

  it("parse_version_code accepts positive whole numbers only", () => {
    const out = ruby(`
      ok = ["95", 95, " 95 "].map { |c| PlayRelease.parse_version_code(c) }
      bad = ["0", "-1", "9.5", "", nil, "95a", "095", "1e3"].map do |c|
        PlayRelease.parse_version_code(c)
        "accepted"
      rescue ArgumentError => e
        e.message
      end
      puts JSON.generate(ok: ok, bad: bad)
    `);
    assert.deepEqual(out.ok, [95, 95, 95]);
    for (const message of out.bad)
      assert.match(message, /^version_code: expected a positive whole number/);
  });

  it("release_status_for: inProgress below 1, completed at 1", () => {
    const out = ruby(`
      puts JSON.generate(["0.2", "0.999", "1", 1.0].map { |r| PlayRelease.release_status_for(r) })
    `);
    assert.deepEqual(out, ["inProgress", "inProgress", "completed", "completed"]);
  });

  it("android_tag_glob names the merged-main tag of a version code", () => {
    const out = ruby(
      `puts JSON.generate([PlayRelease.android_tag_glob(95), PlayRelease.android_tag_glob("7")])`,
    );
    assert.deepEqual(out, ["mobile@*+android.95", "mobile@*+android.7"]);
  });

  it("android_release_tag? accepts only mobile@<version>+android.<code> exactly", () => {
    const out = ruby(`
      names = %w[
        mobile@1.7.0+android.95 mobile@1.10.2+android.95 mobile-alpha@1.7.0+android.95
        mobile-beta@1.7.0+android.95 mobile@1.7.0+android.950 mobile@1.7.0+android.9
        mobile@1.7.0+ios.95 mobile@1.7.0+android.95x desktop@1.7.0+95 mobile@+android.95
      ]
      puts JSON.generate(names.map { |n| [n, PlayRelease.android_release_tag?(n, 95)] }.to_h)
    `);
    assert.deepEqual(out, {
      "mobile@1.7.0+android.95": true,
      "mobile@1.10.2+android.95": true,
      "mobile-alpha@1.7.0+android.95": false,
      "mobile-beta@1.7.0+android.95": false,
      "mobile@1.7.0+android.950": false,
      "mobile@1.7.0+android.9": false,
      "mobile@1.7.0+ios.95": false,
      "mobile@1.7.0+android.95x": false,
      "desktop@1.7.0+95": false,
      "mobile@+android.95": false,
    });
  });

  it("the android tag glob, through git, keeps closed-testing tags out", () => {
    const d = mkdtempSync(join(tmpdir(), "drafto-play-tag-"));
    try {
      const g = (...args) => {
        const r = spawnSync(
          "git",
          ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
          {
            cwd: d,
            encoding: "utf8",
          },
        );
        assert.equal(r.status, 0, r.stderr);
        return r.stdout;
      };
      g("init", "-q", "-b", "main");
      g("commit", "-q", "--allow-empty", "-m", "c");
      for (const t of [
        "mobile-alpha@1.7.0+android.95",
        "mobile@1.7.0+android.950",
        "mobile@1.7.0+android.95",
      ]) {
        g("tag", t);
      }
      const glob = ruby(`puts JSON.generate(PlayRelease.android_tag_glob(95))`);
      assert.deepEqual(g("tag", "--list", glob).trim().split("\n"), ["mobile@1.7.0+android.95"]);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("next_rollout_step walks the steps and stops at the last", () => {
    const out = ruby(`
      steps = ["0.2", "0.5", "1"]
      puts JSON.generate([nil, 0.2, "0.5", 0.3, 1, 0.9999999999].map { |c| PlayRelease.next_rollout_step(c, steps) } +
                         [PlayRelease.next_rollout_step(0.2, [1, 0.5, 0.2, 0.5])])
    `);
    assert.deepEqual(out, [0.2, 0.5, 1, 0.5, null, null, 0.5]);
  });

  it("release_summary reports codes as numbers and a missing fraction as null", () => {
    const out = ruby(`
      R = Struct.new(:version_codes, :status, :user_fraction, :name)
      puts JSON.generate([
        PlayRelease.release_summary(R.new(["95"], "inProgress", 0.2, "95 (1.7.0)")),
        PlayRelease.release_summary(R.new(["94", "93"], "completed", nil, nil))
      ])
    `);
    assert.deepEqual(out, [
      { versionCodes: [95], status: "inProgress", userFraction: 0.2, name: "95 (1.7.0)" },
      { versionCodes: [94, 93], status: "completed", userFraction: null, name: null },
    ]);
  });
});

describe("PlayRelease.promote", { skip: !HAS_RUBY && "no ruby" }, () => {
  const promote = (client, args = "") =>
    play(`
    PlayRelease.promote(client: ${client}, package_name: "eu.drafto.mobile", build_release: BUILD_RELEASE,
                        build_track: BUILD_TRACK, log: LOG${args})`);

  it("assigns an uploaded code to production as a 20% staged rollout and commits", () => {
    const out = promote(
      `FakePlay.new(bundles: [94, 95, 96], production: prod(rel(94, "completed")))`,
      `, version_code: "95", rollout: "0.2"`,
    );
    assert.equal(out.error, null);
    assert.deepEqual(out.result, {
      platform: "android",
      versionCode: 95,
      rollout: 0.2,
      status: "inProgress",
      dryRun: false,
      superseded: [],
    });
    assert.deepEqual(names(out.calls), [
      "begin_edit",
      "aab_version_codes",
      "tracks",
      "build_release",
      "update_track",
      "commit",
    ]);
    assert.deepEqual(out.calls[0], ["begin_edit", "eu.drafto.mobile"]);
    assert.deepEqual(out.calls[2], ["tracks", "production"]);
    // Only the target release is written: Play keeps the completed 94 serving
    // everyone outside the 20%.
    assert.deepEqual(writes(out.calls), [
      [
        "update_track",
        "production",
        "production",
        [{ version_codes: ["95"], status: "inProgress", user_fraction: 0.2, name: null }],
      ],
    ]);
  });

  it("rollout 1 releases to everyone: completed, no user fraction", () => {
    const out = promote(
      `FakePlay.new(bundles: [95], production: prod(rel(94, "completed")))`,
      `, version_code: 95, rollout: "1"`,
    );
    assert.equal(out.error, null);
    assert.equal(out.result.status, "completed");
    assert.equal(out.result.rollout, 1);
    assert.deepEqual(writes(out.calls)[0][3], [
      { version_codes: ["95"], status: "completed", user_fraction: null, name: null },
    ]);
  });

  it("dry_run has Play validate the edit, then deletes it — never commits", () => {
    const out = promote(
      `FakePlay.new(bundles: [95], production: prod(rel(94, "completed")))`,
      `, version_code: 95, rollout: 0.2, dry_run: true`,
    );
    assert.equal(out.error, null);
    assert.equal(out.result.dryRun, true);
    assert.deepEqual(names(out.calls).slice(-3), ["update_track", "validate", "abort"]);
    assert.ok(!names(out.calls).includes("commit"));
  });

  it("refuses a code Play holds no bundle for, writing nothing and deleting the edit", () => {
    const out = promote(
      `FakePlay.new(bundles: [94, 96], production: prod(rel(94, "completed")))`,
      `, version_code: 95, rollout: 0.2`,
    );
    assert.match(
      out.error,
      /^PlayRelease::Refused: Version code 95 is not an uploaded bundle of eu\.drafto\.mobile/,
    );
    assert.deepEqual(names(out.calls), ["begin_edit", "aab_version_codes", "abort"]);
  });

  it("refuses a stale candidate below a code production already serves", () => {
    const out = promote(
      `FakePlay.new(bundles: [95, 96], production: prod(rel(96, "completed")))`,
      `, version_code: 95, rollout: 0.2`,
    );
    assert.match(out.error, /Production already has version code 96, newer than 95/);
    assert.equal(writes(out.calls).length, 0);
    assert.equal(names(out.calls).at(-1), "abort");
  });

  it("a newer DRAFT on production does not count as served", () => {
    const out = promote(
      `FakePlay.new(bundles: [95, 96], production: prod(rel(94, "completed"), rel(96, "draft")))`,
      `, version_code: 95, rollout: 0.2`,
    );
    assert.equal(out.error, null);
    assert.equal(out.result.status, "inProgress");
  });

  it("a code already on production (not a draft) is reported, not written: a retried promote is safe", () => {
    const out = promote(
      `FakePlay.new(bundles: [95], production: prod(rel(94, "completed"), rel(95, "inProgress", 0.2)))`,
      `, version_code: 95, rollout: 0.2`,
    );
    assert.equal(out.error, null);
    assert.deepEqual(out.result, {
      platform: "android",
      versionCode: 95,
      rollout: 0.2,
      status: "inProgress",
      dryRun: false,
      alreadyOnProduction: true,
      superseded: [],
    });
    assert.equal(writes(out.calls).length, 0);
    assert.equal(names(out.calls).at(-1), "abort");
  });

  it("an already-halted code is reported as halted, never silently resumed", () => {
    const out = promote(
      `FakePlay.new(bundles: [95], production: prod(rel(95, "halted", 0.2)))`,
      `, version_code: 95, rollout: 0.5`,
    );
    assert.equal(out.error, null);
    assert.equal(out.result.status, "halted");
    assert.equal(out.result.rollout, 0.2);
    assert.equal(writes(out.calls).length, 0);
  });

  it("a completed code already on production reports rollout 1", () => {
    const out = promote(
      `FakePlay.new(bundles: [95], production: prod(rel(95, "completed")))`,
      `, version_code: 95, rollout: 0.2`,
    );
    assert.equal(out.result.status, "completed");
    assert.equal(out.result.rollout, 1);
    assert.equal(out.result.alreadyOnProduction, true);
  });

  it("a draft release of the code is reused (keeping its name) and started", () => {
    const out = promote(
      `FakePlay.new(bundles: [95], production: prod(rel(94, "completed"), rel(95, "draft", nil, "95 (1.7.0)")))`,
      `, version_code: 95, rollout: 0.2`,
    );
    assert.equal(out.error, null);
    assert.ok(!names(out.calls).includes("build_release"), "the draft must be reused");
    assert.deepEqual(writes(out.calls)[0][3], [
      { version_codes: ["95"], status: "inProgress", user_fraction: 0.2, name: "95 (1.7.0)" },
    ]);
  });

  it("refuses a production draft that holds other version codes besides the requested one", () => {
    // Review finding: the draft was reused whole, so its untagged code 96 (a
    // pre-merge internal-track build) went to 20% of production users behind the
    // tag-checked 95, and DRAFTO_RESULT reported only 95.
    for (const dryRun of ["", ", dry_run: true"]) {
      const out = promote(
        `FakePlay.new(bundles: [90, 95, 96], production: prod(rel(90, "completed"), rel([95, 96], "draft")))`,
        `, version_code: 95, rollout: 0.2${dryRun}`,
      );
      assert.equal(out.result, null, dryRun);
      assert.match(
        out.error,
        /^PlayRelease::Refused: The production draft release holding version code 95 also holds 96\. Promoting it would ship 96 as well, and only 95 was checked\. Remove 96 from that release in the Play Console/,
        dryRun,
      );
      assert.equal(writes(out.calls).length, 0, dryRun);
      assert.ok(!names(out.calls).includes("commit"), dryRun);
      assert.ok(!names(out.calls).includes("validate"), dryRun);
      assert.equal(names(out.calls).at(-1), "abort", dryRun);
    }
  });

  it("names every other code in a multi-code draft, lowest first", () => {
    const out = promote(
      `FakePlay.new(bundles: [93, 95, 97], production: prod(rel([97, 95, 93, 97], "draft")))`,
      `, version_code: 95, rollout: 0.2`,
    );
    assert.match(out.error, /also holds 93, 97\. Promoting it would ship 93, 97 as well/);
    assert.equal(writes(out.calls).length, 0);
  });

  it("replacing an unfinished rollout of an older code names it in superseded", () => {
    const out = promote(
      `FakePlay.new(bundles: [95, 97], production: prod(rel(94, "completed"), rel(95, "inProgress", 0.5)))`,
      `, version_code: 97, rollout: 0.2`,
    );
    assert.equal(out.error, null);
    assert.deepEqual(out.result.superseded, [95]);
    assert.deepEqual(writes(out.calls)[0][3], [
      { version_codes: ["97"], status: "inProgress", user_fraction: 0.2, name: null },
    ]);
  });

  it("creates the production track when Play has none yet", () => {
    const out = promote(
      `FakePlay.new(bundles: [95], production: nil)`,
      `, version_code: 95, rollout: 0.2`,
    );
    assert.equal(out.error, null);
    assert.ok(out.calls.some(([n, t]) => n === "build_track" && t === "production"));
    assert.deepEqual(writes(out.calls)[0].slice(1, 3), ["production", "production"]);
  });

  it("bad arguments fail before any Play call", () => {
    for (const args of [
      `, version_code: "abc", rollout: 0.2`,
      `, version_code: 95, rollout: "20"`,
      `, version_code: 95, rollout: 0`,
      `, version_code: 95, rollout: "1.5"`,
    ]) {
      const out = promote(`FakePlay.new(bundles: [95])`, args);
      assert.match(out.error, /^ArgumentError: /, args);
      assert.deepEqual(out.calls, [], args);
    }
  });

  it("two production releases holding the code are refused", () => {
    const out = promote(
      `FakePlay.new(bundles: [95], production: prod(rel(95, "inProgress", 0.2), rel([95, 96], "draft")))`,
      `, version_code: 95, rollout: 0.2`,
    );
    assert.match(out.error, /More than one production release holds version code 95/);
  });

  it("a failed commit propagates and the edit is still deleted", () => {
    const out = promote(
      `FakePlay.new(bundles: [95], production: prod(rel(94, "completed")), fail: { "commit" => "Google Api Error: 500" })`,
      `, version_code: 95, rollout: 0.2`,
    );
    assert.match(out.error, /Google Api Error: 500/);
    assert.deepEqual(names(out.calls).slice(-2), ["commit", "abort"]);
  });

  it("a failed begin_edit leaves no edit to delete", () => {
    const out = promote(
      `FakePlay.new(bundles: [95], fail: { "begin_edit" => "401" })`,
      `, version_code: 95, rollout: 0.2`,
    );
    assert.match(out.error, /401/);
    assert.deepEqual(names(out.calls), ["begin_edit"]);
  });

  it("an abort that fails never masks the real error", () => {
    const out = promote(
      `FakePlay.new(bundles: [94], fail: { "abort" => "edit gone" })`,
      `, version_code: 95, rollout: 0.2`,
    );
    assert.match(out.error, /not an uploaded bundle/);
  });
});

describe("PlayRelease.set_rollout", { skip: !HAS_RUBY && "no ruby" }, () => {
  const setRollout = (production, args) =>
    play(`
    PlayRelease.set_rollout(client: FakePlay.new(production: ${production}), package_name: "eu.drafto.mobile",
                            log: LOG${args})`);
  const STAGED = `prod(rel(94, "completed"), rel(95, "inProgress", 0.2))`;

  it("raises a staged rollout, writing only that release", () => {
    const out = setRollout(STAGED, `, version_code: 95, rollout: "0.5"`);
    assert.equal(out.error, null);
    assert.deepEqual(out.result, {
      platform: "android",
      versionCode: 95,
      rollout: 0.5,
      status: "inProgress",
      dryRun: false,
      changed: true,
    });
    assert.deepEqual(writes(out.calls)[0][3], [
      { version_codes: ["95"], status: "inProgress", user_fraction: 0.5, name: null },
    ]);
    assert.equal(names(out.calls).at(-1), "commit");
  });

  it("rollout 1 completes it", () => {
    const out = setRollout(STAGED, `, version_code: 95, rollout: 1`);
    assert.equal(out.result.status, "completed");
    assert.deepEqual(writes(out.calls)[0][3], [
      { version_codes: ["95"], status: "completed", user_fraction: null, name: null },
    ]);
  });

  it("the same fraction again changes nothing", () => {
    const out = setRollout(STAGED, `, version_code: 95, rollout: "0.2"`);
    assert.equal(out.error, null);
    assert.equal(out.result.changed, false);
    assert.equal(out.result.rollout, 0.2);
    assert.equal(writes(out.calls).length, 0);
    assert.equal(names(out.calls).at(-1), "abort");
  });

  it("refuses to lower a staged rollout", () => {
    const out = setRollout(`prod(rel(95, "inProgress", 0.5))`, `, version_code: 95, rollout: 0.2`);
    assert.match(out.error, /Play does not lower a staged rollout \(0\.5 → 0\.2\)/);
    assert.equal(writes(out.calls).length, 0);
  });

  it("a completed release: 1 is a no-op, a fraction is refused", () => {
    const done = setRollout(`prod(rel(95, "completed"))`, `, version_code: 95, rollout: 1`);
    assert.equal(done.error, null);
    assert.equal(done.result.changed, false);
    assert.equal(done.result.rollout, 1);
    const narrow = setRollout(`prod(rel(95, "completed"))`, `, version_code: 95, rollout: 0.5`);
    assert.match(narrow.error, /already rolled out to everyone \(completed\)/);
  });

  it("never resumes a halted release unless resume: true", () => {
    const refused = setRollout(`prod(rel(95, "halted", 0.2))`, `, version_code: 95, rollout: 0.5`);
    assert.match(
      refused.error,
      /halted on production\. Resuming it is a deliberate step: re-run with resume:true/,
    );
    assert.equal(writes(refused.calls).length, 0);

    const resumed = setRollout(
      `prod(rel(95, "halted", 0.2))`,
      `, version_code: 95, rollout: 0.5, resume: true`,
    );
    assert.equal(resumed.error, null);
    assert.equal(resumed.result.status, "inProgress");
    assert.deepEqual(writes(resumed.calls)[0][3], [
      { version_codes: ["95"], status: "inProgress", user_fraction: 0.5, name: null },
    ]);

    // Resuming at the halted fraction is a change (halted → inProgress); below it is refused.
    const same = setRollout(
      `prod(rel(95, "halted", 0.2))`,
      `, version_code: 95, rollout: 0.2, resume: true`,
    );
    assert.equal(same.result.changed, true);
    const lower = setRollout(
      `prod(rel(95, "halted", 0.5))`,
      `, version_code: 95, rollout: 0.2, resume: true`,
    );
    assert.match(lower.error, /does not lower/);
  });

  it("refuses a code that is not on production, or only a draft there", () => {
    assert.match(
      setRollout(STAGED, `, version_code: 96, rollout: 0.5`).error,
      /Version code 96 is not on the production track — promote it first/,
    );
    assert.match(
      setRollout(`nil`, `, version_code: 95, rollout: 0.5`).error,
      /not on the production track/,
    );
    assert.match(
      setRollout(`prod(rel(95, "draft"))`, `, version_code: 95, rollout: 0.5`).error,
      /is a draft on production/,
    );
  });

  it("refuses to widen or resume a release that also holds other version codes", () => {
    // Raising it would give the unchecked code to more users too.
    const raised = setRollout(
      `prod(rel(94, "completed"), rel([95, 96], "inProgress", 0.2))`,
      `, version_code: 95, rollout: 0.5`,
    );
    assert.match(
      raised.error,
      /^PlayRelease::Refused: The production inProgress release holding version code 95 also holds 96\. Raising its rollout would ship 96 as well/,
    );
    assert.equal(writes(raised.calls).length, 0);
    assert.equal(names(raised.calls).at(-1), "abort");

    const resumed = setRollout(
      `prod(rel([95, 96], "halted", 0.2))`,
      `, version_code: 95, rollout: 0.5, resume: true`,
    );
    assert.match(
      resumed.error,
      /halted release holding version code 95 also holds 96\. Resuming it/,
    );
    assert.equal(writes(resumed.calls).length, 0);

    // Nothing is written for a completed one at 1, so there is nothing to refuse.
    const done = setRollout(`prod(rel([95, 96], "completed"))`, `, version_code: 95, rollout: 1`);
    assert.equal(done.error, null);
    assert.equal(done.result.changed, false);
  });

  it("dry_run validates without committing", () => {
    const out = setRollout(STAGED, `, version_code: 95, rollout: 0.5, dry_run: true`);
    assert.equal(out.result.dryRun, true);
    assert.deepEqual(names(out.calls).slice(-3), ["update_track", "validate", "abort"]);
  });
});

describe("PlayRelease.halt and production_status", { skip: !HAS_RUBY && "no ruby" }, () => {
  const halt = (production, args = "") =>
    play(`
    PlayRelease.halt(client: FakePlay.new(production: ${production}), package_name: "eu.drafto.mobile",
                     version_code: 95, log: LOG${args})`);

  it("halts a staged rollout, keeping its fraction", () => {
    const out = halt(`prod(rel(94, "completed"), rel(95, "inProgress", 0.2))`);
    assert.equal(out.error, null);
    assert.deepEqual(out.result, {
      platform: "android",
      versionCode: 95,
      rollout: 0.2,
      status: "halted",
      dryRun: false,
      changed: true,
    });
    assert.deepEqual(writes(out.calls)[0][3], [
      { version_codes: ["95"], status: "halted", user_fraction: 0.2, name: null },
    ]);
    assert.equal(names(out.calls).at(-1), "commit");
  });

  it("halts a completed release (no fraction)", () => {
    const out = halt(`prod(rel(95, "completed"))`);
    assert.equal(out.result.status, "halted");
    assert.equal(out.result.rollout, null);
  });

  it("halts a release that also holds other codes: stopping a rollout gives nobody a build", () => {
    const out = halt(`prod(rel([95, 96], "inProgress", 0.2))`);
    assert.equal(out.error, null);
    assert.deepEqual(writes(out.calls)[0][3], [
      { version_codes: ["95", "96"], status: "halted", user_fraction: 0.2, name: null },
    ]);
  });

  it("an already-halted release changes nothing", () => {
    const out = halt(`prod(rel(95, "halted", 0.5))`);
    assert.equal(out.result.changed, false);
    assert.equal(writes(out.calls).length, 0);
  });

  it("refuses a missing code or a draft", () => {
    assert.match(
      halt(`prod(rel(94, "completed"))`).error,
      /not on the production track — there is nothing to halt/,
    );
    assert.match(halt(`prod(rel(95, "draft"))`).error, /only a draft on production/);
  });

  it("dry_run validates without committing", () => {
    const out = halt(`prod(rel(95, "inProgress", 0.2))`, `, dry_run: true`);
    assert.deepEqual(names(out.calls).slice(-3), ["update_track", "validate", "abort"]);
  });

  it("production_status reads the track and writes nothing", () => {
    const out = play(`
    PlayRelease.production_status(
      client: FakePlay.new(production: prod(rel(94, "completed", nil, "94 (1.6.0)"), rel(95, "inProgress", 0.2, "95 (1.7.0)"))),
      package_name: "eu.drafto.mobile", log: LOG
    )`);
    assert.equal(out.error, null);
    assert.deepEqual(out.result, {
      platform: "android",
      track: "production",
      releases: [
        { versionCodes: [94], status: "completed", userFraction: null, name: "94 (1.6.0)" },
        { versionCodes: [95], status: "inProgress", userFraction: 0.2, name: "95 (1.7.0)" },
      ],
    });
    assert.deepEqual(names(out.calls), ["begin_edit", "tracks", "abort"]);
  });

  it("production_status of an app with no production track lists no releases", () => {
    const out = play(
      `PlayRelease.production_status(client: FakePlay.new, package_name: "eu.drafto.mobile")`,
    );
    assert.deepEqual(out.result.releases, []);
  });
});
