# frozen_string_literal: true

require "digest"
require "json"

# The release train's store texts (ADR-0132) for both Fastfiles: read what App
# Store Connect holds, save the approved texts to the version being prepared,
# and read them back. The Google Play half is in
# apps/mobile/fastlane/play_release.rb, because there the texts share one edit
# with the release.
#
# It holds no fastlane state and takes the Spaceship app object duck-typed, so
# scripts/__tests__/store-texts-ruby.test.mjs runs it against fakes with plain
# `ruby`. Only the fields below are ever read or written: never screenshots,
# review information, the demo account, age rating or pricing.
module StoreTexts
  # The texts can't be shipped as approved. `reasons` go on the Release issue.
  class Refused < StandardError
    attr_reader :reasons

    def initialize(reasons)
      @reasons = Array(reasons)
      super(@reasons.join("; "))
    end
  end

  # Our field => App Store Connect's attribute, on the version's localization.
  # The attribute names are the API's own: create_app_store_version_localization
  # sends them as they are, and update passes them through.
  VERSION_FIELDS = {
    "whatsNew" => "whatsNew",
    "description" => "description",
    "keywords" => "keywords",
    "promotionalText" => "promotionalText",
    "supportUrl" => "supportUrl",
    "marketingUrl" => "marketingUrl"
  }.freeze

  # The same for the app-level localization, which iOS and macOS share.
  APP_FIELDS = { "name" => "name", "subtitle" => "subtitle", "privacyUrl" => "privacyPolicyUrl" }.freeze

  # App Store Connect's attribute => Spaceship's reader.
  READERS = {
    "whatsNew" => :whats_new, "description" => :description, "keywords" => :keywords,
    "promotionalText" => :promotional_text, "supportUrl" => :support_url, "marketingUrl" => :marketing_url,
    "name" => :name, "subtitle" => :subtitle, "privacyPolicyUrl" => :privacy_policy_url
  }.freeze

  # The states a version's texts can be changed in.
  EDITABLE_STATES = %w[PREPARE_FOR_SUBMISSION DEVELOPER_REJECTED REJECTED METADATA_REJECTED INVALID_BINARY].freeze

  # App information that is on sale, or was.
  OLD_APP_INFO_STATES = %w[READY_FOR_DISTRIBUTION REPLACED_WITH_NEW_INFO].freeze

  SHA256 = /\A[0-9a-f]{64}\z/

  # What JavaScript's trim() removes. Ruby's strip leaves the non-ASCII ones.
  BLANK = "[\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]"
  EDGE_BLANKS = /\A#{BLANK}+|#{BLANK}+\z/

  # The form texts are compared in. It must equal store-texts.mjs normaliseText,
  # or a text the issue showed looks changed to the lane.
  def self.normalise(text)
    text.to_s.gsub(/\r\n?/, "\n").split("\n", -1).map { |line| line.sub(/[ \t]+\z/, "") }.join("\n").gsub(EDGE_BLANKS, "")
  end

  # The approved texts for `platform`: `<dir>/store-texts-<sha256>.json`, refused
  # unless its content has that hash and it was approved for this platform and,
  # when given, this version. Returns the file's data: "locales" is
  # { "<store locale>" => { field => text } }, and "seen" the same shape with
  # what the store held when the Release issue showed the approved texts.
  def self.load(dir:, sha256:, platform:, version: nil)
    raise ArgumentError, "texts: expected a sha256, got #{sha256.inspect}" unless sha256.to_s.match?(SHA256)
    raise ArgumentError, "texts: DRAFTO_STORE_TEXTS_DIR is not set" if dir.to_s.empty?

    path = File.join(dir, "store-texts-#{sha256}.json")
    raise ArgumentError, "texts: no approved texts file #{path}" unless File.file?(path)

    raw = File.binread(path)
    raise ArgumentError, "texts: #{path} does not match its hash" unless Digest::SHA256.hexdigest(raw) == sha256

    data = JSON.parse(raw.force_encoding(Encoding::UTF_8))
    raise ArgumentError, "texts: approved for #{data['platform'].inspect}, not #{platform}" unless data["platform"] == platform
    if version && data["version"] != version
      raise ArgumentError, "texts: approved for version #{data['version'].inspect}, not #{version}"
    end

    locales = data["locales"]
    raise ArgumentError, "texts: #{path} holds no texts" if !locales.is_a?(Hash) || locales.empty?

    { "locales" => locales, "seen" => data["seen"] || {} }
  end

  # Texts the store holds now that neither the approval nor the Release issue
  # knows: someone typed them after the issue was last updated. `held` is
  # { locale => { field => text } }. An empty text replaces nothing.
  def self.unseen_changes(approved, held, also: {})
    held.flat_map do |locale, fields|
      fields.filter_map do |field, text|
        known = ["", approved["locales"].dig(locale, field), approved["seen"].dig(locale, field), also.dig(locale, field)]
        next if known.compact.map { |other| normalise(other) }.include?(normalise(text))

        "the #{locale} #{field} was changed in the store after this issue showed it"
      end
    end
  end

  # ---------- App Store Connect ----------

  # What the texts lane reports: the version page being prepared (or, with none,
  # the newest one), and the "What's New" of the version on sale. `app_infos`
  # returns the app's app-information records (Spaceship::ConnectAPI AppInfo).
  def self.apple_read(app:, platform:, app_infos:)
    live = live_version(app, platform)
    current = app.get_edit_app_store_version(platform: platform) ||
              app.get_in_review_app_store_version(platform: platform) || live
    app_info = current_app_info(app_infos)
    editable = !current.nil? && EDITABLE_STATES.include?(current.app_version_state.to_s)
    version_locs = current.nil? ? [] : current.get_app_store_version_localizations
    app_locs = app_info.nil? ? [] : app_info.get_app_info_localizations
    live_locs = live.nil? ? [] : live.get_app_store_version_localizations

    {
      "version" => current&.version_string,
      "editable" => editable,
      "listing" => version_locs.to_h do |loc|
        fields = pick(loc, VERSION_FIELDS.reject { |field, _| field == "whatsNew" })
        [loc.locale, pick(app_locs.find { |other| other.locale == loc.locale }, APP_FIELDS).merge(fields)]
      end,
      # In every language, also one this version page doesn't have: iOS and
      # macOS share these, so the other app's page can have brought it.
      "appListing" => app_locs.to_h { |loc| [loc.locale, pick(loc, APP_FIELDS)] },
      "whatsNew" => editable ? version_locs.to_h { |loc| [loc.locale, normalise(loc.whats_new)] } : {},
      "previousVersion" => live&.version_string,
      "previousWhatsNew" => live_locs.to_h { |loc| [loc.locale, normalise(loc.whats_new)] }
    }
  end

  # Saves `texts` (load) to the editable version and to the app-level
  # localizations, changing only fields that differ and creating a language the
  # page doesn't have. Then reads everything back. Raises Refused, before
  # anything is submitted, when a text can't be saved as approved, and before
  # anything is written when the store holds a text nobody was shown. Returns
  # the changed fields as ["<locale> <field>", ...].
  def self.apple_save!(app:, platform:, version:, approved:, app_infos:, log: nil)
    texts = approved["locales"]
    unless EDITABLE_STATES.include?(version.app_version_state.to_s)
      raise Refused, "version #{version.version_string} is #{version.app_version_state}, so its texts can't be changed"
    end

    previous = live_whats_new(app, platform)
    refuse_repeated_whats_new!(previous, texts)
    version_locs = version.get_app_store_version_localizations
    extra = version_locs.map(&:locale) - texts.keys
    raise Refused, extra.map { |locale| "the version page has #{locale}, and no texts were approved for it" } unless extra.empty?

    # The save below uses the very records checked here, so it can't replace a
    # text this check didn't see.
    app_info = current_app_info(app_infos)
    app_locs = app_info&.get_app_info_localizations || []
    unseen = unseen_changes(
      approved,
      version_locs.to_h { |loc| [loc.locale, pick(loc, VERSION_FIELDS)] },
      also: previous.transform_values { |text| { "whatsNew" => text } }
    )
    # The app information can have a language the version page doesn't: only the
    # approved ones are ours.
    ours = app_locs.select { |loc| texts.key?(loc.locale) }
    unseen.concat(unseen_changes(approved, ours.to_h { |loc| [loc.locale, pick(loc, APP_FIELDS)] }))
    raise Refused, unseen unless unseen.empty?

    # First the app-level texts: they can be locked, and then nothing else
    # should have changed.
    changed = save_app_level(app_info, app_locs, texts, log)
    texts.each do |locale, fields|
      changed.concat(
        save_localization(
          version_locs.find { |loc| loc.locale == locale }, locale, fields, VERSION_FIELDS, log,
          create: ->(attributes) { version.create_app_store_version_localization(attributes: attributes) }
        )
      )
    end

    problems = mismatches(version.get_app_store_version_localizations, texts, VERSION_FIELDS)
    problems.concat(mismatches(current_app_info(app_infos)&.get_app_info_localizations || [], texts, APP_FIELDS))
    raise Refused, problems unless problems.empty?

    say(log, "Store texts read back and equal to the approved ones (#{texts.keys.join(', ')})")
    changed
  end

  # The version on sale. App Store Connect keeps every released version in
  # READY_FOR_DISTRIBUTION, in no useful order, so the highest number is the one
  # (Spaceship's get_live_app_store_version takes the first).
  def self.live_version(app, platform)
    filter = { platform: platform, appVersionState: "READY_FOR_DISTRIBUTION,PROCESSING_FOR_DISTRIBUTION" }
    app.get_app_store_versions(filter: filter).max_by { |version| Gem::Version.new(version.version_string) }
  end

  # The app information that goes out next: the one not on sale yet, else the
  # one on sale. Read afresh each time, because a save must be read back.
  def self.current_app_info(app_infos)
    infos = app_infos.call
    infos.find { |info| !OLD_APP_INFO_STATES.include?(info.state.to_s) } ||
      infos.find { |info| info.state.to_s == "READY_FOR_DISTRIBUTION" }
  end

  def self.live_whats_new(app, platform)
    live = live_version(app, platform)
    live.nil? ? {} : live.get_app_store_version_localizations.to_h { |loc| [loc.locale, normalise(loc.whats_new)] }
  end

  def self.refuse_repeated_whats_new!(previous, texts)
    same = texts.keys.select { |locale| !previous[locale].to_s.empty? && previous[locale] == normalise(texts[locale]["whatsNew"]) }
    return if same.empty?

    raise Refused, same.map { |locale| "the #{locale} \"What's New\" is identical to the previous version's" }
  end

  def self.save_app_level(info, locs, texts, log)
    return [] if mismatches(locs, texts, APP_FIELDS).empty?

    unless info && EDITABLE_STATES.include?(info.state.to_s)
      raise Refused, "the app's name, subtitle or privacy link has to change, and App Store Connect has no editable " \
                     "app information right now (iOS and macOS share it, and it is locked while either is in review)"
    end

    texts.flat_map do |locale, fields|
      save_localization(
        locs.find { |loc| loc.locale == locale }, locale, fields, APP_FIELDS, log,
        create: ->(attributes) { info.create_app_info_localization(attributes: attributes) }
      )
    end
  end

  # Runs a write. App Store Connect turning a text down is a refusal: sending it
  # again can't help. Spaceship raises other classes for a failed login, a rate
  # limit and a server error, which stay errors, so the train tries again. A
  # localization's update wraps every one of them in AppStoreLocalizationError,
  # so there the cause tells them apart.
  def self.refusing_rejections(locale)
    yield
  rescue StandardError => e
    error = e.class.name == "Spaceship::AppStoreLocalizationError" && e.cause ? e.cause : e
    raise unless error.class.name == "Spaceship::UnexpectedResponse" && !error.message.start_with?("Temporary App Store Connect error")

    raise Refused, "App Store Connect turned down the #{locale} texts: #{error.message.gsub(/\s+/, ' ').strip[0, 300]}"
  end

  def self.save_localization(loc, locale, fields, mapping, log, create:)
    wanted = mapping.to_h { |field, attribute| [attribute, normalise(fields[field])] }
    if loc.nil?
      refusing_rejections(locale) { create.call({ "locale" => locale }.merge(wanted)) }
      say(log, "Created #{locale}: #{mapping.keys.join(', ')}")
      return mapping.keys.map { |field| "#{locale} #{field}" }
    end

    differs = wanted.reject { |attribute, text| normalise(loc.public_send(READERS.fetch(attribute))) == text }
    return [] if differs.empty?

    refusing_rejections(locale) { loc.update(attributes: differs) }
    names = mapping.select { |_, attribute| differs.key?(attribute) }.keys
    say(log, "Changed #{locale}: #{names.join(', ')}")
    names.map { |field| "#{locale} #{field}" }
  end

  def self.mismatches(locs, texts, mapping)
    texts.flat_map do |locale, fields|
      loc = locs.find { |other| other.locale == locale }
      next ["App Store Connect has no #{locale} texts after they were saved"] if loc.nil?

      mapping.filter_map do |field, attribute|
        next if normalise(loc.public_send(READERS.fetch(attribute))) == normalise(fields[field])

        "the #{locale} #{field} App Store Connect holds is not the approved one"
      end
    end
  end

  def self.pick(loc, mapping)
    mapping.to_h { |field, attribute| [field, loc.nil? ? "" : normalise(loc.public_send(READERS.fetch(attribute)))] }
  end

  def self.say(log, message)
    log&.call(message)
  end

  private_class_method :live_version, :current_app_info, :live_whats_new, :refuse_repeated_whats_new!, :save_app_level, :refusing_rejections, :save_localization,
                       :mismatches, :pick, :say
end
