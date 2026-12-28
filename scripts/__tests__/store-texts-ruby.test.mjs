// The Ruby half of the train's store texts (ADR-0132): scripts/lib/store_texts.rb
// against a fake App Store Connect, and PlayRelease's text handling against a
// fake Play client. Plain `ruby`: no fastlane, no store account, no network.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normaliseText, payloadFile } from "../lib/store-texts.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLAY_RELEASE_RB = resolve(REPO, "apps/mobile/fastlane/play_release.rb");
const skip =
  spawnSync("ruby", ["-v"], { encoding: "utf8" }).status === 0 ? false : "ruby not installed";

const PRELUDE = String.raw`
require "json"
require ARGV[0]
$calls = []
def run
  { result: yield, error: nil, calls: $calls }
rescue StandardError => e
  { result: nil, error: "#{e.class}: #{e.message}", calls: $calls }
end

READERS = StoreTexts::READERS
class Loc
  attr_reader :locale
  def initialize(locale, attrs, sticky: [])
    @locale = locale
    @attrs = attrs.dup
    @sticky = sticky
  end
  READERS.each { |attribute, reader| define_method(reader) { @attrs[attribute] } }
  def update(attributes:)
    $calls << ["update", @locale, attributes.keys]
    @attrs.merge!(attributes.reject { |k, _| @sticky.include?(k) })
  end
end
class Version
  attr_reader :version_string, :app_version_state
  def initialize(number, state, locs)
    @version_string, @app_version_state, @locs = number, state, locs
  end
  def get_app_store_version_localizations
    @locs
  end
  def create_app_store_version_localization(attributes:)
    $calls << ["create", attributes["locale"], attributes.keys - ["locale"]]
    @locs << Loc.new(attributes["locale"], attributes)
  end
end
class Info
  attr_reader :state
  def initialize(state, locs)
    @state, @locs = state, locs
  end
  def get_app_info_localizations
    @locs
  end
  def create_app_info_localization(attributes:)
    $calls << ["create-app", attributes["locale"], attributes.keys - ["locale"]]
    @locs << Loc.new(attributes["locale"], attributes)
  end
end
class App
  def initialize(live, edit = nil)
    @live, @edit = live, edit
  end
  def get_app_store_versions(filter:)
    raise "wrong filter" unless filter[:appVersionState].include?("READY_FOR_DISTRIBUTION")
    @live
  end
  def get_edit_app_store_version(platform:)
    @edit
  end
  def get_in_review_app_store_version(platform:)
    nil
  end
end
V = { "whatsNew" => "Old", "description" => "D", "keywords" => "K", "promotionalText" => "P",
      "supportUrl" => "S", "marketingUrl" => "M" }.freeze
A = { "name" => "Drafto", "subtitle" => "Sub", "privacyPolicyUrl" => "PP" }.freeze
WANT = { "whatsNew" => "New", "description" => "D", "keywords" => "K", "promotionalText" => "P",
         "supportUrl" => "S", "marketingUrl" => "M", "name" => "Drafto", "subtitle" => "Sub", "privacyUrl" => "PP" }.freeze
SEEN = WANT.merge("whatsNew" => "Old").freeze
# 1.9.1 first: App Store Connect lists released versions in no useful order.
def live
  [Version.new("1.9.1", "READY_FOR_DISTRIBUTION", [Loc.new("en-US", V.merge("whatsNew" => "Older"))]),
   Version.new("1.10.0", "READY_FOR_DISTRIBUTION", [Loc.new("en-US", V)])]
end
def save(edit, info: Info.new("PREPARE_FOR_SUBMISSION", [Loc.new("en-US", A)]), locales: { "en-US" => WANT }, seen: { "en-US" => SEEN })
  infos = [Info.new("READY_FOR_DISTRIBUTION", [Loc.new("en-US", A.merge("subtitle" => "live"))]), info]
  StoreTexts.apple_save!(app: App.new(live, edit), platform: "IOS", version: edit, app_infos: -> { infos },
                         approved: { "locales" => locales, "seen" => seen })
end
def editable(attrs = V, state: "PREPARE_FOR_SUBMISSION", **kw)
  Version.new("1.11.0", state, [Loc.new("en-US", attrs, **kw)])
end
`;

function ruby(body, extra = "") {
  const r = spawnSync(
    "ruby",
    ["-e", `${PRELUDE}\n${extra}\nputs JSON.generate(run do\n${body}\nend)`, PLAY_RELEASE_RB],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, `ruby failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

describe("StoreTexts.apple_save!", { skip }, () => {
  it("changes only the fields that differ and reads them back", () => {
    const r = ruby(`save(editable)`);
    assert.equal(r.error, null);
    assert.deepEqual(r.result, ["en-US whatsNew"]);
    assert.deepEqual(r.calls, [["update", "en-US", ["whatsNew"]]]);
  });

  it("writes nothing when the store already holds the approved texts", () => {
    const r = ruby(`save(editable(V.merge("whatsNew" => "New")))`);
    assert.deepEqual([r.error, r.result, r.calls], [null, [], []]);
  });

  it("creates a language the page doesn't have, on the version and the app", () => {
    const r = ruby(
      `save(editable, locales: { "en-US" => WANT, "pl" => WANT.merge("whatsNew" => "Nowe") })`,
    );
    assert.equal(r.error, null);
    assert.deepEqual(
      r.calls.map((c) => c.slice(0, 2)),
      [
        ["create-app", "pl"],
        ["update", "en-US"],
        ["create", "pl"],
      ],
    );
  });

  it("refuses when a saved text reads back differently", () => {
    const r = ruby(`save(editable(sticky: ["whatsNew"]))`);
    assert.match(
      r.error,
      /Refused: the en-US whatsNew App Store Connect holds is not the approved/,
    );
  });

  it("compares with the newest released version, not the first one listed", () => {
    const same = ruby(`save(editable, locales: { "en-US" => WANT.merge("whatsNew" => "Old") })`);
    assert.match(same.error, /identical to the previous version's/);
    assert.deepEqual(same.calls, []);
    const older = ruby(`save(editable, locales: { "en-US" => WANT.merge("whatsNew" => "Older") })`);
    assert.equal(older.error, null);
  });

  it("refuses a text changed in the store after the issue showed it, and writes nothing", () => {
    const r = ruby(`save(editable(V.merge("description" => "Typed later")))`);
    assert.match(r.error, /en-US description was changed in the store after/);
    assert.deepEqual(r.calls, []);
  });

  it("replaces a hand-typed text the issue showed", () => {
    const r = ruby(
      `save(editable(V.merge("whatsNew" => "Typed")), seen: { "en-US" => SEEN.merge("whatsNew" => "Typed") })`,
    );
    assert.equal(r.error, null);
  });

  it("saves the app texts to the records it checked, and catches one typed meanwhile", () => {
    // Another person changes the subtitle right after the check read it.
    const r = ruby(`
      first = Info.new("PREPARE_FOR_SUBMISSION", [Loc.new("en-US", A)])
      later = Info.new("PREPARE_FOR_SUBMISSION", [Loc.new("en-US", A.merge("subtitle" => "Typed"))])
      reads = [first, later]
      edit = editable
      StoreTexts.apple_save!(app: App.new(live, edit), platform: "IOS", version: edit,
                             app_infos: -> { [reads.size > 1 ? reads.shift : reads.first] },
                             approved: { "locales" => { "en-US" => WANT }, "seen" => { "en-US" => SEEN } })`);
    assert.match(r.error, /en-US subtitle App Store Connect holds is not the approved one/);
    assert.deepEqual(r.calls, [["update", "en-US", ["whatsNew"]]], "the typed subtitle is kept");
  });

  it("a text App Store Connect turns down is a refusal; other failures stay errors", () => {
    // As in fastlane 2.242.0: a localization's update wraps every error, a
    // create on the version doesn't.
    const SPACESHIP = `module Spaceship
  class UnexpectedResponse < StandardError; end
  class TooManyRequestsError < StandardError; end
  class AppStoreLocalizationError < StandardError; end
end`;
    const failing = (error) =>
      ruby(
        `v = editable
v.get_app_store_version_localizations.first.define_singleton_method(:update) do |**_|
  raise ${error}
rescue => e
  raise Spaceship::AppStoreLocalizationError, "An exception has occurred for locale: en-US. #{e.message}"
end
save(v)`,
        SPACESHIP,
      ).error;
    assert.match(
      ruby(
        `v = editable
v.define_singleton_method(:create_app_store_version_localization) { |**_| raise Spaceship::UnexpectedResponse, "Bad keyword" }
save(v, locales: { "en-US" => WANT, "pl" => WANT })`,
        SPACESHIP,
      ).error,
      /^StoreTexts::Refused: .*Bad keyword/,
    );
    assert.match(
      failing('Spaceship::UnexpectedResponse, "An attribute value is invalid. - no emoji"'),
      /^StoreTexts::Refused: App Store Connect turned down the en-US texts: An attribute.*no emoji/,
    );
    assert.match(
      failing('Spaceship::TooManyRequestsError, "slow down"'),
      /^Spaceship::AppStoreLocalizationError.*slow down/,
    );
    assert.match(
      failing('Spaceship::UnexpectedResponse, "Temporary App Store Connect error: {}"'),
      /^Spaceship::AppStoreLocalizationError.*Temporary/,
    );
  });
  it("refuses a language nobody approved", () => {
    const r = ruby(
      `save(Version.new("1.11.0", "PREPARE_FOR_SUBMISSION", [Loc.new("en-US", V), Loc.new("de-DE", V)]))`,
    );
    assert.match(r.error, /has de-DE, and no texts were approved/);
    assert.deepEqual(r.calls, []);
  });

  it("refuses a version that is in review", () => {
    assert.match(ruby(`save(editable(state: "WAITING_FOR_REVIEW"))`).error, /can't be changed/);
  });

  it("locked app information: fine when nothing changes, refused before any write when it does", () => {
    const locked = (sub) =>
      ruby(
        `save(editable, info: Info.new("WAITING_FOR_REVIEW", [Loc.new("en-US", A.merge("subtitle" => "${sub}"))]), seen: { "en-US" => SEEN.merge("subtitle" => "${sub}") })`,
      );
    assert.equal(locked("Sub").error, null);
    const r = locked("Other");
    assert.match(r.error, /no editable app information right now/);
    assert.deepEqual(r.calls, []);
  });
});

it("both halves compare texts in the same form", { skip }, () => {
  const texts = [
    " a \r\nb\t\n\n",
    "Hello\u00a0",
    "\u00a0\u2003Hello\ufeff",
    "a\u00a0\nb",
    "\u2028x\u3000",
    "\u0085x\u0085",
    "a\rb\v",
    "Zażółć ",
    "\u0000x\u0000",
    "",
  ];
  const r = ruby(
    `JSON.parse(${JSON.stringify(JSON.stringify(texts)).replaceAll("#", "\\#")}).map { |t| StoreTexts.normalise(t) }`,
  );
  assert.deepEqual(r.result, texts.map(normaliseText));
});

describe("StoreTexts.apple_read", { skip }, () => {
  it("reports the shared app texts in a language the version page lacks, so a save isn't refused", () => {
    const r = ruby(`
      infos = -> { [Info.new("PREPARE_FOR_SUBMISSION", [Loc.new("en-US", A), Loc.new("pl", A.merge("subtitle" => "Stary"))])] }
      read = StoreTexts.apple_read(app: App.new(live, editable), platform: "MAC_OS", app_infos: infos)
      seen = read["appListing"].merge("en-US" => SEEN)
      edit = editable
      shared = infos.call
      StoreTexts.apple_save!(app: App.new(live, edit), platform: "MAC_OS", version: edit, app_infos: -> { shared },
                             approved: { "locales" => { "en-US" => WANT, "pl" => WANT }, "seen" => seen })
      read`);
    assert.equal(r.error, null);
    assert.deepEqual(Object.keys(r.result.listing), ["en-US"]);
    assert.equal(r.result.appListing.pl.subtitle, "Stary");
  });

  it("reports the version in preparation, and the one on sale as the previous", () => {
    const r = ruby(`
      StoreTexts.apple_read(app: App.new(live, editable(V.merge("whatsNew" => "Draft"))), platform: "IOS",
                            app_infos: -> { [Info.new("PREPARE_FOR_SUBMISSION", [Loc.new("en-US", A)])] })`);
    assert.equal(r.error, null);
    assert.deepEqual(r.calls, []);
    assert.equal(r.result.version, "1.11.0");
    assert.equal(r.result.editable, true);
    assert.deepEqual(r.result.whatsNew, { "en-US": "Draft" });
    assert.equal(r.result.previousVersion, "1.10.0");
    assert.deepEqual(r.result.previousWhatsNew, { "en-US": "Old" });
    assert.equal(r.result.listing["en-US"].subtitle, "Sub");
    assert.equal(r.result.listing["en-US"].privacyUrl, "PP");
  });
  it("with nothing in preparation reports the version on sale as not editable", () => {
    const r = ruby(
      `StoreTexts.apple_read(app: App.new(live), platform: "IOS", app_infos: -> { [] })`,
    );
    assert.equal(r.result.version, "1.10.0");
    assert.equal(r.result.editable, false);
    assert.deepEqual(r.result.whatsNew, {});
  });
});

describe("StoreTexts.load", { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), "store-texts-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const { json, sha256 } = payloadFile({
    platform: "ios",
    version: "1.11.0",
    locales: { pl: { whatsNew: "Zażółć „gęślą” jaźń" } },
    seen: {},
  });
  writeFileSync(join(dir, `store-texts-${sha256}.json`), json);
  const load = (args = "", sha = sha256) =>
    ruby(
      `StoreTexts.load(dir: ${JSON.stringify(dir)}, sha256: "${sha}", platform: "ios", version: "1.11.0"${args})`,
    );
  it("reads the file node wrote, Polish included", () => {
    assert.equal(load().result.locales.pl.whatsNew, "Zażółć „gęślą” jaźń");
  });
  it("refuses a changed file, a missing one and a bad name", () => {
    const other = "b".repeat(64);
    writeFileSync(join(dir, `store-texts-${other}.json`), json);
    assert.match(load("", other).error, /does not match its hash/);
    assert.match(load("", "c".repeat(64)).error, /no approved texts file/);
    assert.match(load("", "../x").error, /expected a sha256/);
  });
  it("refuses texts approved for another platform or version", () => {
    const at = (platform, version) =>
      ruby(
        `StoreTexts.load(dir: ${JSON.stringify(dir)}, sha256: "${sha256}", platform: "${platform}", version: "${version}")`,
      ).error;
    assert.match(at("macos", "1.11.0"), /not macos/);
    assert.match(at("ios", "1.12.0"), /not 1\.12\.0/);
  });
});

const FAKE_PLAY = String.raw`
Rel = Struct.new(:version_codes, :status, :user_fraction, :name, :country_targeting, :release_notes, keyword_init: true)
Trk = Struct.new(:track, :releases, keyword_init: true)
Note = Struct.new(:language, :text, keyword_init: true)
Lst = Struct.new(:language, :title, :short_description, :full_description, :video, keyword_init: true)
class FakePlay
  attr_accessor :lossy
  def initialize(releases, listings)
    @releases, @listings = releases, listings
  end
  def begin_edit(package_name:); $calls << ["begin"]; end
  def abort_current_edit; $calls << ["abort"]; end
  def validate_current_edit!; $calls << ["validate"]; end
  def commit_current_edit!(changes_in_review_behavior:)
    $calls << ["commit", changes_in_review_behavior]
    @listings.first.title = "Console" if lossy == :after_commit
  end
  def aab_version_codes; [110, 111]; end
  def tracks(*_names); [Trk.new(track: "production", releases: @releases)]; end
  def update_track(_name, track)
    $calls << ["track", track.releases.map { |r| r.release_notes.map(&:to_h) }]
    @releases = track.releases
  end
  def listings; @listings.map(&:dup); end
  def update_listing_for_language(language:, title:, short_description:, full_description:, video:)
    $calls << ["listing", language, video]
    return if lossy == :listing
    @listings.reject! { |l| l.language == language }
    @listings << Lst.new(language: language, title: title, short_description: short_description,
                         full_description: full_description, video: video)
  end
end
def old_release(note = "Old")
  Rel.new(version_codes: ["110"], status: "completed", name: "1.10.0", release_notes: [Note.new(language: "en-US", text: note)])
end
def listing(**over)
  Lst.new(language: "en-US", title: "Drafto", short_description: "Short", full_description: "Full", video: "vid", **over)
end
P = { "whatsNew" => "New", "title" => "Drafto", "shortDescription" => "Short", "fullDescription" => "Full" }.freeze
APPROVED = { "locales" => { "en-US" => P, "pl-PL" => P.merge("whatsNew" => "Nowe") },
             "seen" => { "en-US" => P.merge("whatsNew" => "") } }.freeze
def promote(client, texts: APPROVED, dry_run: false)
  PlayRelease.promote(client: client, package_name: "x", version_code: 111, rollout: 0.2, texts: texts, dry_run: dry_run,
                      build_release: ->(**a) { Rel.new(**a) }, build_track: ->(**a) { Trk.new(**a) },
                      build_note: ->(**a) { Note.new(**a) })
end
`;
const play = (body) => ruby(body, FAKE_PLAY);
const did = (r) => r.calls.map((c) => c[0]);

describe("PlayRelease.promote with approved texts", { skip }, () => {
  it("saves the listing and the notes in the release's own edit, then reads them back", () => {
    const r = play(`promote(FakePlay.new([old_release], [listing]))`);
    assert.equal(r.error, null);
    assert.deepEqual(did(r), ["begin", "listing", "track", "commit", "begin", "abort"]);
    assert.deepEqual(r.calls[1], ["listing", "pl-PL", null]);
    assert.deepEqual(r.calls[2][1][0], [
      { language: "en-US", text: "New" },
      { language: "pl-PL", text: "Nowe" },
    ]);
    assert.deepEqual(r.result.textsMismatch, []);
  });
  it("keeps the listing's promo video when it changes the texts", () => {
    const r = play(
      `promote(FakePlay.new([old_release], [listing(title: "Was")]), texts: { "locales" => { "en-US" => P }, "seen" => { "en-US" => P.merge("title" => "Was") } })`,
    );
    assert.equal(r.error, null);
    assert.deepEqual(r.calls[1], ["listing", "en-US", "vid"]);
  });
  for (const [what, client, re] of [
    ["the previous release's notes", `FakePlay.new([old_release("New")], [listing])`, /identical/],
    [
      "a listing changed after it was shown",
      `FakePlay.new([old_release], [listing(title: "Typed")])`,
      /title was changed in the store/,
    ],
    [
      "draft notes nobody was shown",
      `FakePlay.new([old_release, Rel.new(version_codes: ["111"], status: "draft", release_notes: [Note.new(language: "en-US", text: "Typed")])], [listing])`,
      /whatsNew was changed in the store/,
    ],
    [
      "draft notes in a language nobody approved",
      `FakePlay.new([old_release, Rel.new(version_codes: ["111"], status: "draft", release_notes: [Note.new(language: "de-DE", text: "Neu")])], [listing])`,
      /release draft has de-DE notes/,
    ],
    [
      "a language nobody approved",
      `FakePlay.new([old_release], [listing, listing(language: "de-DE")])`,
      /has de-DE/,
    ],
    [
      "a listing that doesn't read back",
      `FakePlay.new([old_release], [listing]).tap { |c| c.lossy = :listing }`,
      /pl-PL title Google Play holds is not the approved/,
    ],
  ]) {
    it(`commits nothing on ${what}`, () => {
      const r = play(`promote(${client})`);
      assert.match(r.error, /StoreTexts::Refused/);
      assert.match(r.error, re);
      assert.equal(did(r).includes("commit"), false);
      assert.equal(did(r).at(-1), "abort");
    });
  }
  it("a listing Google Play turns down is a refusal; other failures stay errors", () => {
    const failing = (status) =>
      play(`c = FakePlay.new([old_release], [listing])
api = Class.new(StandardError) { define_method(:status_code) { ${status} } }
c.define_singleton_method(:update_listing_for_language) do |**_|
  raise api, "badRequest"
rescue => e
  raise "Google Api Error: #{e.message} - Title is not allowed"
end
promote(c)`);
    const refused = failing(400);
    assert.match(refused.error, /^StoreTexts::Refused: Google Play turned down the pl-PL listing/);
    assert.equal(did(refused).includes("commit"), false);
    for (const status of [401, 403, 429, 503])
      assert.match(failing(status).error, /^RuntimeError: Google Api Error/);
  });
  it("a dry run only validates", () => {
    const r = play(`promote(FakePlay.new([old_release], [listing]), dry_run: true)`);
    assert.deepEqual(did(r), ["begin", "listing", "track", "validate", "abort"]);
  });
  it("reports a difference found after the commit", () => {
    const r = play(
      `promote(FakePlay.new([old_release], [listing]).tap { |c| c.lossy = :after_commit })`,
    );
    assert.equal(r.error, null);
    assert.match(r.result.textsMismatch.join(), /en-US title/);
  });
  it("without texts touches no listing and no notes", () => {
    const r = play(
      `c = FakePlay.new([Rel.new(version_codes: ["111"], status: "draft", release_notes: [])], [listing])\npromote(c, texts: nil)`,
    );
    assert.equal(r.error, null);
    assert.deepEqual(did(r), ["begin", "track", "commit"]);
    assert.equal("textsMismatch" in r.result, false);
  });
});

it(
  "PlayRelease.store_texts reads the listing, the last notes and a draft's, and commits nothing",
  {
    skip,
  },
  () => {
    const r = play(
      `PlayRelease.store_texts(package_name: "x", client: FakePlay.new([old_release, Rel.new(version_codes: ["111"], status: "draft", release_notes: [Note.new(language: "en-US", text: "Typed")])], [listing]))`,
    );
    assert.deepEqual(did(r), ["begin", "abort"]);
    assert.equal(r.result.texts.listing["en-US"].shortDescription, "Short");
    assert.deepEqual(r.result.texts.previousWhatsNew, { "en-US": "Old" });
    assert.deepEqual(r.result.texts.whatsNew, { "en-US": "Typed" });
    assert.equal(r.result.texts.editable, true);
  },
);
