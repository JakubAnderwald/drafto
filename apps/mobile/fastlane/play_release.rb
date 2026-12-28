# frozen_string_literal: true

require File.expand_path("../../../scripts/lib/store_texts.rb", __dir__)

# Pure helpers for the Android (Google Play) lanes in ./Fastfile. They hold no
# fastlane state, so scripts/__tests__/play-release.test.mjs loads this file with
# plain `ruby` and checks them without fastlane, a Play account or a build.
module PlayRelease
  # Every Play track a release can sit on. Play needs a version code that is
  # unique across the whole app and higher than any code already uploaded, so
  # the next code is computed from all of them, not just the target track: the
  # internal track was at 87 while closed testing (alpha) held 82, so "alpha max
  # + 1" would have tried to reuse 83, which Play rejects.
  TRACKS = %w[internal alpha beta production].freeze

  # The tracks whose releases share the `mobile@` tag with iOS TestFlight. Their
  # testers (and, for production, the public) see every build, so the next
  # internal or TestFlight build's notes may start from one of their tags.
  SHARED_TAG_TRACKS = %w[internal production].freeze

  # The tag prefix every iOS and internal-track build uses. The notes generator
  # (apps/mobile/scripts/generate-release-notes.sh) and
  # scripts/comment-released-issues.mjs take their range start from it.
  SHARED_TAG_PREFIX = "mobile@"

  # Raised when a track's version codes could not be read. fastlane's
  # google_play_track_version_codes already returns [] for an empty, missing or
  # release-less track (supply maps Play's 404 trackEmpty / "Track not found" to
  # [], and in 2.242.0 a track with no `releases`, such as our open-testing
  # `beta`, too; 2.232.2 raised on it), so a raise here is a real failure:
  # network, a 5xx, auth.
  # Guessing that track is empty could reuse a code it holds, which Play only
  # rejects at upload, after the whole build.
  class TrackUnreadable < StandardError; end

  # Calls the block once per track and returns { track => [codes] }. The first
  # track the block raises for stops the lot with TrackUnreadable — no
  # exception counts as an empty track.
  def self.collect_version_codes(tracks = TRACKS)
    tracks.each_with_object({}) do |track, codes|
      codes[track] = Array(yield(track)).map(&:to_i)
    rescue StandardError => e
      raise TrackUnreadable,
            "Could not read version codes from Google Play track '#{track}' (#{e.message}). " \
            "Every track is needed to pick a version code Play has not used; retry once the " \
            "Play API answers."
    end
  end

  # One above the highest code on any track.
  def self.next_version_code(codes)
    (codes.values.flatten.max || 0) + 1
  end

  # The channel name in the customer-facing "Now live in <label>." comment and
  # the In Test build comment.
  def self.track_label(track, build)
    channel =
      case track
      when "production" then "Google Play"
      when "internal" then "Google Play internal track"
      when "alpha" then "Google Play closed testing"
      when "beta" then "Google Play open testing"
      else raise ArgumentError, "Unknown Google Play track: #{track.inspect}"
      end
    "#{channel} (build #{build})"
  end

  # Whether a release on this track posts "Now live" on the support issues it
  # closes. Closed testing (alpha) is a hand-picked tester list that the people
  # who reported an issue are generally not on, so the notice would point them
  # at a build they cannot install. An issue is announced once per platform
  # (scripts/lib/now-live.mjs), so an alpha notice would also suppress the
  # internal-track or production one they could act on.
  def self.announces_release?(track)
    %w[internal production].include?(track)
  end

  # The prefix of this track's release tag (`<prefix><version>+android.<code>`).
  # Closed and open testing get their own (`mobile-alpha@`, `mobile-beta@`):
  # a commit that shipped only there must not become the range start for the
  # next internal-track or TestFlight build's notes, or for its "Now live" walk,
  # since those testers never got it. `mobile-alpha@*` does not match the
  # `mobile@*` glob those readers list.
  def self.tag_prefix(track)
    SHARED_TAG_TRACKS.include?(track) ? SHARED_TAG_PREFIX : "mobile-#{track}@"
  end

  # The tag globs generate-release-notes.sh tries, in order, for this track's
  # notes: the newest tag not on HEAD from the first glob that has one starts
  # the range. Closed testing starts from its own previous release, and falls
  # back to the newest shared release before it has one.
  def self.notes_tag_globs(track)
    prefix = tag_prefix(track)
    globs = ["#{prefix}*"]
    globs << "#{SHARED_TAG_PREFIX}*" unless prefix == SHARED_TAG_PREFIX
    globs
  end

  # Whether the lane writes generated notes onto the track's releases. Not on
  # production: there they become the public listing's "What's new", and the
  # generator can only see commits since the last tagged build (usually the
  # last internal beta), not since the last production release, which no tag
  # marks apart. Production notes are written by hand in the Play Console.
  def self.posts_release_notes?(track)
    track != "production"
  end

  # ---------- production promote / staged rollout (release train) ----------
  #
  # The `promote`, `set_rollout`, `halt` and `release_status` lanes in ./Fastfile
  # put a bundle that is ALREADY uploaded (a tagged internal-track beta) on the
  # production track and walk its staged rollout. They never build.
  #
  # Why these drive Supply::Client directly instead of `upload_to_play_store`
  # (read from fastlane 2.242.0's supply/lib/supply/uploader.rb):
  #   - `upload_to_play_store(track: "production", version_code:, rollout:)` with
  #     every upload skipped takes Uploader#update_rollout (:132-164). That only
  #     looks for an inProgress or draft release ALREADY on the production track,
  #     so the first promote of a code fails with "Unable to find the requested
  #     release", and a halted release can never be found to resume.
  #   - `track: "internal", track_promote_to: "production"` takes
  #     Uploader#promote_track (:193-243), which looks the release up among the
  #     releases internal SERVES now. The Play API returns only those, and the
  #     factory's pre-merge betas supersede a release candidate on internal within
  #     hours, so the candidate is usually not there (fastlane#18497).
  #     `track_promote_force` builds the release from version_code/version_name
  #     without checking that Play holds such a bundle.
  # Driving the edit ourselves (begin_edit, aab_version_codes, tracks,
  # update_track, then commit_current_edit! or validate_current_edit!) assigns an
  # existing version code to production with the exact status and user fraction,
  # checks the bundle exists first, and validates without committing on a dry run.
  #
  # The release written is the target release alone (`releases: [release]`), the
  # form Google documents for starting, raising, completing and halting a staged
  # rollout, and the one supply itself sends: Play keeps the previous completed
  # release serving every user outside the rollout fraction.
  #
  # Commit policy. Play commits the whole app, not one edit: "Committing an edit
  # will send all changes for review, including changes ready to send for review
  # in the Developer Console" (developers.google.com/android-publisher/
  # concurrency-considerations). No API call commits this edit alone or lists the
  # Console changes waiting to be sent, and changesNotSentForReview=true does not
  # isolate it either: it parks this edit's changes with those others until
  # someone sends them from the Console. So a promote, rollout or halt is run
  # with nothing else ready to send in the Play Console, and finish_edit logs
  # that before every commit. play_production in ./Fastfile turns off supply's
  # rescue_changes_not_sent_for_review: when Play will not send a change for
  # review automatically (after a rejected update), supply would recommit it
  # with changesNotSentForReview=true, which leaves the rollout parked in the
  # Console while the lane reports it committed. The lane fails instead.
  #
  # Changes already in review. A commit with no changesInReviewBehavior cancels
  # any review in progress and resubmits everything. That includes the train's
  # own last promote: if Google is still reviewing a 20% rollout when the next
  # step comes due, the 50% commit would restart the review and skip the 20%
  # stage. So promote and set_rollout commit with ERROR_IF_IN_REVIEW and fail
  # instead; `cancel_review: true` is the operator's explicit override. halt
  # always cancels the review: an emergency stop must win over a pending one.
  # Supply's own commit cannot send the parameter, so play_production in
  # ./Fastfile extends the client with CommitInReview.
  #
  # Every driver takes the client duck-typed (the Supply::Client methods above),
  # plus builders for the android-publisher TrackRelease / Track objects, so
  # scripts/__tests__/play-release.test.mjs runs them against a fake client with
  # plain `ruby`.

  PRODUCTION_TRACK = "production"

  # edits.commit changesInReviewBehavior: what a commit does when Play already
  # has changes in review. See "Changes already in review" above.
  ERROR_IF_IN_REVIEW = "ERROR_IF_IN_REVIEW"
  CANCEL_IN_REVIEW_AND_SUBMIT = "CANCEL_IN_REVIEW_AND_SUBMIT"

  # TrackRelease.status values (Supply::ReleaseStatus).
  COMPLETED = "completed"
  IN_PROGRESS = "inProgress"
  HALTED = "halted"
  DRAFT = "draft"

  # Two user fractions closer than this are the same rollout.
  FRACTION_EPSILON = 1e-9

  # A promote / rollout / halt request the production track cannot take. The
  # lane turns it into UI.user_error!, so nothing is half-applied: every driver
  # raises before it writes, and an unfinished edit is deleted.
  class Refused < StandardError; end

  # A Play version code: digits only, never 0.
  def self.parse_version_code(raw)
    text = raw.to_s.strip
    raise ArgumentError, "version_code: expected a positive whole number, got #{raw.inspect}" unless text.match?(/\A[1-9]\d*\z/)

    Integer(text, 10)
  end

  # A rollout fraction in (0, 1]: "0.2" is 20% of users, "1" is everyone.
  # Percentages ("20") and anything that is not a plain decimal are refused, so
  # a typo can never roll a release out to everyone. The range is checked on
  # the exact decimal, before it becomes a Float: Float("1.00000000000000001")
  # and Float("0.99999999999999999") are both 1.0, so a float check would take
  # the first and turn the second, a staged fraction, into everyone. A staged
  # value is returned only if its Float is still below 1.
  def self.parse_rollout(raw)
    exact =
      if raw.is_a?(Numeric)
        raw
      else
        text = raw.to_s.strip
        raise ArgumentError, "rollout: expected a fraction such as 0.2, got #{raw.inspect}" unless text.match?(/\A\d*\.?\d+\z/)

        Rational(text)
      end
    value = exact.to_f
    unless value.finite? && exact > 0 && exact <= 1 && value > 0
      raise ArgumentError, "rollout: expected a fraction in (0, 1] (0.2 = 20% of users, 1 = everyone), got #{raw.inspect}"
    end
    if exact < 1 && value >= 1
      raise ArgumentError, "rollout: expected a fraction Play can stage below 1, got #{raw.inspect}: it rounds to 1.0 " \
                           "(everyone). Pass 1 to release to everyone, or a smaller fraction"
    end

    value
  end

  # inProgress for a staged rollout, completed for everyone.
  def self.release_status_for(rollout)
    parse_rollout(rollout) < 1 ? IN_PROGRESS : COMPLETED
  end

  # The `git tag -l` glob of the release tag the Android beta lane pushed for
  # this version code on merged main (tag_release in ./Fastfile).
  def self.android_tag_glob(code)
    "#{SHARED_TAG_PREFIX}*+android.#{parse_version_code(code)}"
  end

  # Whether `name` is that tag exactly: `mobile@<version>+android.<code>`.
  # Closed testing's `mobile-alpha@…` (a hand-picked tester list) and a longer
  # code that merely ends in these digits do not count.
  def self.android_release_tag?(name, code)
    pattern = /\A#{Regexp.escape(SHARED_TAG_PREFIX)}[0-9A-Za-z.-]+\+android\.#{parse_version_code(code)}\z/
    name.to_s.match?(pattern)
  end

  # The step after `current` in `steps` (fractions, e.g. [0.2, 0.5, 1]), or nil
  # once `current` has reached the last. A nil `current` (not promoted yet)
  # gives the first step. The release-train engine computes its own steps in
  # JS (FACTORY_TRAIN_PLAY_STEPS); this is its reference.
  def self.next_rollout_step(current, steps)
    sorted = Array(steps).map { |step| parse_rollout(step) }.uniq.sort
    return sorted.first if current.nil?

    now = current.to_f
    sorted.find { |step| step > now + FRACTION_EPSILON }
  end

  # One release as the DRAFTO_RESULT line reports it.
  def self.release_summary(release)
    fraction = release.user_fraction
    {
      "versionCodes" => Array(release.version_codes).map(&:to_i),
      "status" => release.status,
      "userFraction" => fraction.nil? ? nil : fraction.to_f,
      "name" => release.name
    }
  end

  # The production release holding `code`, or nil.
  def self.find_release(releases, code)
    matches = Array(releases).select { |release| Array(release.version_codes).map(&:to_i).include?(code) }
    raise Refused, "More than one production release holds version code #{code} — fix the track in the Play Console" if matches.size > 1

    matches.first
  end

  # Refuses to write `release` when it holds version codes besides `code`.
  # Play serves every code in a release, so writing it would ship (or widen)
  # those codes too, while only `code` was checked: the promote lane's tag
  # guard proves `code` alone is a build of merged main. A production draft can
  # hold several codes (saved in the Play Console with two bundles, or left by
  # `upload_to_play_store(release_status: "draft")`), and one of them can be an
  # untagged pre-merge internal-track build. The lane cannot tell which codes
  # the operator meant, so it changes nothing and names them. `halt` is exempt:
  # stopping a rollout never gives anyone a build.
  def self.refuse_other_codes!(release, code, consequence)
    others = (Array(release.version_codes).map(&:to_i) - [code]).uniq.sort
    return if others.empty?

    listed = others.join(", ")
    raise Refused, "The production #{release.status} release holding version code #{code} also holds #{listed}. " \
                   "#{consequence} would ship #{listed} as well, and only #{code} was checked. Remove #{listed} " \
                   "from that release in the Play Console (or discard the draft), then run the lane again"
  end

  # Puts `version_code`, already uploaded, on production: a staged rollout at
  # `rollout` (inProgress), or everyone at 1 (completed). Returns the
  # DRAFTO_RESULT payload. Refuses a code Play holds no bundle for, and one
  # below a version code production already serves (users cannot downgrade).
  # Promoting a code production already has (not as a draft) changes nothing
  # and reports its current state, so a retried promote is safe. A draft of the
  # code is reused (keeping its name and notes) only when it holds that code
  # alone; see refuse_other_codes!.
  #
  # With `texts` (StoreTexts.load), the same edit also saves the store listing
  # and the release's "What's new" and compares both before it commits, so Play
  # gets the build and its texts together or neither. They are read back once
  # more after the commit; a difference then can't be undone here, so it is
  # reported as "textsMismatch". `build_note` builds a LocalizedText.
  def self.promote(client:, package_name:, version_code:, rollout:, build_release:, build_track:, cancel_review: false,
                   dry_run: false, texts: nil, build_note: nil, log: nil)
    result = promote_in_edit(
      client: client, package_name: package_name, version_code: version_code, rollout: rollout,
      build_release: build_release, build_track: build_track, cancel_review: cancel_review, dry_run: dry_run,
      texts: texts, build_note: build_note, log: log
    )
    return result if texts.nil? || dry_run

    result.merge("textsMismatch" => committed_text_problems(client, package_name, result["versionCode"], texts["locales"]))
  end

  def self.promote_in_edit(client:, package_name:, version_code:, rollout:, build_release:, build_track:, cancel_review:,
                           dry_run:, texts:, build_note:, log:)
    code = parse_version_code(version_code)
    fraction = parse_rollout(rollout)
    status = release_status_for(fraction)

    in_edit(client, package_name) do |edit|
      uploaded = Array(client.aab_version_codes).map(&:to_i)
      unless uploaded.include?(code)
        raise Refused, "Version code #{code} is not an uploaded bundle of #{package_name} — promote only uploads " \
                       "nothing, so the build must already be in Play (its internal-track beta)"
      end

      track = client.tracks(PRODUCTION_TRACK).first
      releases = Array(track&.releases)
      existing = find_release(releases, code)
      if existing && existing.status != DRAFT
        say(log, "Version code #{code} is already on production (#{existing.status}) — nothing to change")
        next result_for(code, existing, dry_run).merge("alreadyOnProduction" => true, "superseded" => [])
      end
      refuse_other_codes!(existing, code, "Promoting it") if existing

      live = releases.reject { |release| release.equal?(existing) || release.status == DRAFT }
      newer = live.flat_map { |release| Array(release.version_codes).map(&:to_i) }.select { |other| other > code }
      unless newer.empty?
        raise Refused, "Production already has version code #{newer.max}, newer than #{code} — Play users cannot " \
                       "downgrade, so this candidate is stale"
      end

      superseded = live.select { |release| [IN_PROGRESS, HALTED].include?(release.status) }
                       .flat_map { |release| Array(release.version_codes).map(&:to_i) }
      say(log, "Replacing the unfinished production rollout of #{superseded.join(', ')}") unless superseded.empty?

      release = existing || build_release.call(version_codes: [code.to_s])
      if texts
        # Before the draft's own status changes: its notes count as typed by hand.
        refuse_repeated_notes!(live, texts["locales"])
        refuse_unseen_texts!(client, releases, texts)
      end
      apply_status(release, status, fraction, log)
      if texts
        save_listings(client, texts["locales"], log)
        release.release_notes = texts["locales"].map do |language, fields|
          build_note.call(language: language, text: StoreTexts.normalise(fields["whatsNew"]))
        end
      end
      write_track(client, track, release, build_track)
      if texts
        problems = text_problems(client, code, texts["locales"])
        raise StoreTexts::Refused, problems unless problems.empty?
      end
      finish_edit(client, edit, dry_run, log, in_review: in_review_behavior(cancel_review))
      say(log, "#{dry_run ? 'Validated (not committed)' : 'Committed'}: version code #{code} → production, " \
               "#{status}#{status == IN_PROGRESS ? " at #{fraction}" : ''}")
      {
        "platform" => "android", "versionCode" => code, "rollout" => fraction, "status" => status,
        "dryRun" => dry_run, "superseded" => superseded
      }
    end
  end

  # The store listing's fields => Supply::Listing's readers.
  LISTING_FIELDS = {
    "title" => :title, "shortDescription" => :short_description, "fullDescription" => :full_description
  }.freeze

  # What the texts lane reports, read-only: the listing per language, and the
  # "What's new" of the newest production release and of a production draft, if
  # there is one. A listing draft saved in the Play Console is not in it: no API
  # call shows one.
  def self.store_texts(client:, package_name:, log: nil)
    in_edit(client, package_name) do |_edit|
      releases = Array(client.tracks(PRODUCTION_TRACK).first&.releases)
      newest = newest_live_release(releases)
      draft = draft_notes(releases)
      say(log, "Read the store listing and the newest production release's notes")
      {
        "platform" => "android",
        "texts" => {
          "version" => nil,
          "editable" => !draft.empty?,
          "listing" => client.listings.to_h { |listing| [listing.language, listing_fields(listing)] },
          "whatsNew" => draft,
          "previousVersion" => newest&.name,
          "previousWhatsNew" => release_notes(newest)
        }
      }
    end
  end

  def self.listing_fields(listing)
    LISTING_FIELDS.to_h { |field, reader| [field, StoreTexts.normalise(listing&.public_send(reader))] }
  end

  def self.release_notes(release)
    Array(release&.release_notes).to_h { |note| [note.language, StoreTexts.normalise(note.text)] }
  end

  # The notes typed on production drafts, which the promote replaces.
  def self.draft_notes(releases)
    releases.select { |release| release.status == DRAFT }.map { |release| release_notes(release) }.reduce({}, :merge)
  end

  # Refuses to replace a listing text or draft notes the Release issue didn't
  # show, or to drop draft notes in a language nobody approved.
  def self.refuse_unseen_texts!(client, releases, approved)
    held = client.listings.to_h { |listing| [listing.language, listing_fields(listing)] }
    notes = draft_notes(releases)
    extra = notes.reject { |language, text| text.empty? || approved["locales"].key?(language) }.keys
    raise StoreTexts::Refused, extra.map { |language| "the release draft has #{language} notes, and no texts were approved for it" } unless extra.empty?

    notes.each { |language, text| (held[language] ||= {})["whatsNew"] = text }
    unseen = StoreTexts.unseen_changes(approved, held.slice(*approved["locales"].keys))
    raise StoreTexts::Refused, unseen unless unseen.empty?
  end

  def self.newest_live_release(releases)
    releases.reject { |release| release.status == DRAFT }
            .max_by { |release| Array(release.version_codes).map(&:to_i).max || 0 }
  end

  def self.refuse_repeated_notes!(live, texts)
    previous = release_notes(newest_live_release(live))
    same = texts.keys.select do |language|
      !previous[language].to_s.empty? && previous[language] == StoreTexts.normalise(texts[language]["whatsNew"])
    end
    return if same.empty?

    raise StoreTexts::Refused, same.map { |language| "the #{language} \"What's New\" is identical to the previous release's" }
  end

  # Runs a listing write. Google Play turning a text down (HTTP 400) is a
  # refusal: sending it again can't help. Supply reports every API error as a
  # FastlaneError, so the cause tells them apart; the others stay errors.
  def self.refusing_rejections(language)
    yield
  rescue StandardError => e
    raise unless e.cause.respond_to?(:status_code) && e.cause.status_code == 400

    raise StoreTexts::Refused, "Google Play turned down the #{language} listing: #{e.message.gsub(/\s+/, ' ').strip[0, 300]}"
  end

  # Writes the listings that differ, creating a missing language. The listing's
  # promo video is not one of our texts, so it is sent back as it is.
  def self.save_listings(client, texts, log)
    listings = client.listings
    extra = listings.map(&:language) - texts.keys
    raise StoreTexts::Refused, extra.map { |l| "the listing has #{l}, and no texts were approved for it" } unless extra.empty?

    texts.each do |language, fields|
      current = listings.find { |listing| listing.language == language }
      wanted = LISTING_FIELDS.keys.to_h { |field| [field, StoreTexts.normalise(fields[field])] }
      next if current && listing_fields(current) == wanted

      refusing_rejections(language) do
        client.update_listing_for_language(
          language: language, title: wanted["title"], short_description: wanted["shortDescription"],
          full_description: wanted["fullDescription"], video: current&.video
        )
      end
      say(log, "#{current ? 'Changed' : 'Created'} the #{language} store listing")
    end
  end

  # How what the open edit holds differs from `texts`: [] when it is the same.
  def self.text_problems(client, code, texts)
    release = find_release(Array(client.tracks(PRODUCTION_TRACK).first&.releases), code)
    notes = release_notes(release)
    listings = client.listings
    texts.flat_map do |language, fields|
      listing = listing_fields(listings.find { |other| other.language == language })
      held = listing.merge("whatsNew" => notes[language].to_s)
      held.filter_map do |field, text|
        "the #{language} #{field} Google Play holds is not the approved one" if text != StoreTexts.normalise(fields[field])
      end
    end
  end

  # text_problems in a fresh edit. The release is out by now, so a failed read
  # is reported like a difference instead of failing the lane.
  def self.committed_text_problems(client, package_name, code, texts)
    in_edit(client, package_name) { |_edit| text_problems(client, code, texts) }
  rescue StandardError => e
    ["the texts could not be read back after the release (#{e.class})"]
  end

  # Raises (or completes, at 1) the staged rollout of `version_code` on
  # production. Play cannot lower a rollout or narrow a completed release, so
  # both are refused; the same fraction again changes nothing. A HALTED release
  # is resumed only with `resume: true`: someone stopped it on purpose (the
  # `halt` lane or the Play Console), and the train's timer must never undo that.
  # A staged resume under a newer production release is refused: Play resumes
  # it then only to everyone, and write_track would drop the newer release.
  def self.set_rollout(client:, package_name:, version_code:, rollout:, resume: false, cancel_review: false,
                       dry_run: false, log: nil)
    code = parse_version_code(version_code)
    fraction = parse_rollout(rollout)
    status = release_status_for(fraction)

    in_edit(client, package_name) do |edit|
      track = client.tracks(PRODUCTION_TRACK).first
      releases = Array(track&.releases)
      release = find_release(releases, code)
      raise Refused, "Version code #{code} is not on the production track — promote it first" if release.nil?

      current = release.user_fraction&.to_f
      case release.status
      when COMPLETED
        if fraction < 1
          raise Refused, "Version code #{code} is already rolled out to everyone (completed); Play cannot narrow " \
                         "it to #{fraction} — halt it instead"
        end
        say(log, "Version code #{code} is already rolled out to everyone — nothing to change")
        next result_for(code, release, dry_run).merge("changed" => false)
      when HALTED
        unless resume
          raise Refused, "Version code #{code} is halted on production. Resuming it is a deliberate step: re-run " \
                         "with resume:true"
        end
        newer = newer_live_releases(releases, release, code)
        # Any resume, staged or to everyone: the lane writes only this release
        # to the track, so the newer one would be dropped.
        unless newer.empty?
          named = newer.map { |other| "#{Array(other.version_codes).map(&:to_i).max} (#{other.status})" }.join(", ")
          raise Refused, "Version code #{code} is halted under a newer production release, #{named}. Play resumes a " \
                         "halted release under a newer one only to everyone, never to a staged fraction, and this " \
                         "lane writes only #{code} to the track, so it would also drop #{named}. Halt or raise the " \
                         "newer release instead, or resume #{code} to everyone from the Play Console"
        end
      when IN_PROGRESS
        # Only a repeat of the same staged fraction is a no-op. rollout:1 asks
        # for completed, a different status, even from 0.9999999995.
        if status == IN_PROGRESS && current && (fraction - current).abs < FRACTION_EPSILON
          say(log, "Version code #{code} is already at #{current} — nothing to change")
          next result_for(code, release, dry_run).merge("changed" => false)
        end
      when DRAFT
        raise Refused, "Version code #{code} is a draft on production — promote it to start a rollout"
      else
        raise Refused, "Version code #{code} has an unknown production status #{release.status.inspect}"
      end
      refuse_other_codes!(release, code, release.status == HALTED ? "Resuming it" : "Raising its rollout")
      if current && fraction < current - FRACTION_EPSILON
        raise Refused, "Play does not lower a staged rollout (#{current} → #{fraction}) — halt it instead"
      end

      apply_status(release, status, fraction, log)
      write_track(client, track, release, nil)
      finish_edit(client, edit, dry_run, log, in_review: in_review_behavior(cancel_review))
      say(log, "#{dry_run ? 'Validated (not committed)' : 'Committed'}: version code #{code} → #{status}" \
               "#{status == IN_PROGRESS ? " at #{fraction}" : ''}")
      { "platform" => "android", "versionCode" => code, "rollout" => fraction, "status" => status, "dryRun" => dry_run,
        "changed" => true }
    end
  end

  # Stops the production rollout of `version_code`: no new user gets it, and
  # those who have it keep it. Halting an already-halted release changes nothing.
  # Only the newest production release is halted; see refuse_serving_fallback!.
  def self.halt(client:, package_name:, version_code:, dry_run: false, log: nil)
    code = parse_version_code(version_code)

    in_edit(client, package_name) do |edit|
      track = client.tracks(PRODUCTION_TRACK).first
      releases = Array(track&.releases)
      release = find_release(releases, code)
      raise Refused, "Version code #{code} is not on the production track — there is nothing to halt" if release.nil?

      case release.status
      when HALTED
        say(log, "Version code #{code} is already halted — nothing to change")
        next result_for(code, release, dry_run).merge("changed" => false)
      when DRAFT
        raise Refused, "Version code #{code} is only a draft on production — no user has it, so there is nothing to halt"
      when IN_PROGRESS, COMPLETED
        refuse_serving_fallback!(releases, release, code) if release.status == COMPLETED
        # user_fraction is valid only on inProgress and halted releases: an
        # inProgress one keeps its fraction, a completed one has none.
        release.status = HALTED
        # Play takes country targeting on inProgress production releases only,
        # so a halt that sent it back would be refused.
        drop_country_targeting(release, log, "Play takes country targeting on inProgress releases only, so the " \
                                             "halt drops it. A set_rollout resume cannot restore it and would serve " \
                                             "every country: resume it from the Play Console with these countries, " \
                                             "or leave it halted if they cannot be confirmed")
      else
        raise Refused, "Version code #{code} has an unknown production status #{release.status.inspect}"
      end

      write_track(client, track, release, nil)
      finish_edit(client, edit, dry_run, log, in_review: CANCEL_IN_REVIEW_AND_SUBMIT)
      say(log, "#{dry_run ? 'Validated (not committed)' : 'Committed'}: version code #{code} halted")
      result_for(code, release, dry_run).merge("changed" => true)
    end
  end

  # The production track's releases, read-only.
  def self.production_status(client:, package_name:, log: nil)
    in_edit(client, package_name) do |_edit|
      track = client.tracks(PRODUCTION_TRACK).first
      say(log, "Read the production track (#{Array(track&.releases).size} release(s))")
      {
        "platform" => "android",
        "track" => PRODUCTION_TRACK,
        "releases" => Array(track&.releases).map { |release| release_summary(release) }
      }
    end
  end

  # Runs the block inside one Play edit and deletes the edit unless the block
  # committed it (finish_edit), so a refusal, a dry run or a read leaves nothing
  # pending on Play.
  def self.in_edit(client, package_name)
    edit = { open: false }
    client.begin_edit(package_name: package_name)
    edit[:open] = true
    yield edit
  ensure
    if edit && edit[:open]
      begin
        client.abort_current_edit
      rescue StandardError
        nil # the edit expires on its own; never mask the real error
      end
    end
  end

  # Refuses to halt a completed release that a newer, non-draft production
  # release sits above. While a completed release is halted, Play's GetTrack and
  # ListTracks show its "serving fallback release" (the previous completed one,
  # serving in its place) as the completed release on the track, and Play
  # cannot halt a serving fallback (developers.google.com/android-publisher/
  # tracks). Under a newer staged rollout, the completed release is the one
  # serving everyone outside it. Either way the release to stop is the newer
  # one, so the lane changes nothing and names it.
  def self.refuse_serving_fallback!(releases, release, code)
    newer = newer_live_releases(releases, release, code)
    return if newer.empty?

    named = newer.map { |other| "#{Array(other.version_codes).map(&:to_i).max} (#{other.status})" }.join(", ")
    raise Refused, "Version code #{code} is not the newest production release: #{named} is. Play lists the release " \
                   "that serves in place of a halted one (its serving fallback) as completed and cannot halt it, and " \
                   "a completed release under a newer staged rollout serves every user outside it. Halt or resume " \
                   "the newer release instead, or ship a fixed, higher version code"
  end

  # Non-draft production releases, other than `release`, holding a version
  # code above `code`.
  def self.newer_live_releases(releases, release, code)
    Array(releases).reject { |other| other.equal?(release) || other.status == DRAFT }
                   .select { |other| Array(other.version_codes).any? { |other_code| other_code.to_i > code } }
  end

  # Clears the release's country targeting, logging the countries and the
  # rest-of-world flag it held. Play allows it on inProgress production
  # releases only.
  def self.drop_country_targeting(release, log, why)
    targeting = release.country_targeting
    return if targeting.nil?

    codes = Array(release.version_codes).map(&:to_i).join(", ")
    countries = Array(targeting.countries).join(", ")
    held = countries.empty? ? "a country-targeted rollout" : countries
    held = if targeting.include_rest_of_world
             "#{held} plus the rest of the world (includeRestOfWorld: true)"
           else
             "#{held} only"
           end
    say(log, "Version code #{codes} was staged in #{held}. #{why}")
    release.country_targeting = nil
  end

  # Commits the edit, or on a dry run only asks Play to validate it (in_edit
  # then deletes it). `in_review` is the changesInReviewBehavior. See "Commit
  # policy" and "Changes already in review" above for the log line.
  def self.finish_edit(client, edit, dry_run, log, in_review:)
    if dry_run
      client.validate_current_edit!
    else
      review = if in_review == CANCEL_IN_REVIEW_AND_SUBMIT
                 ", and cancels and resubmits any review in progress"
               else
                 "; it fails if Play has changes in review"
               end
      say(log, "Committing the edit: Play also sends for review any Play Console changes already ready to send#{review}")
      client.commit_current_edit!(changes_in_review_behavior: in_review)
      edit[:open] = false
    end
  end

  def self.in_review_behavior(cancel_review)
    cancel_review ? CANCEL_IN_REVIEW_AND_SUBMIT : ERROR_IF_IN_REVIEW
  end

  # Sets the status and fraction. A release leaving inProgress (completed) also
  # loses its country targeting, which Play takes on inProgress releases only;
  # one that stays inProgress keeps it, so a raise never adds countries.
  def self.apply_status(release, status, fraction, log)
    release.status = status
    release.user_fraction = status == IN_PROGRESS ? fraction : nil
    return if status == IN_PROGRESS

    drop_country_targeting(release, log, "A completed release serves every production country, so its country " \
                                         "targeting is dropped")
  end

  def self.write_track(client, track, release, build_track)
    if track
      track.releases = [release]
    else
      track = build_track.call(track: PRODUCTION_TRACK, releases: [release])
    end
    client.update_track(PRODUCTION_TRACK, track)
  end

  def self.result_for(code, release, dry_run)
    fraction = release.user_fraction
    rollout = fraction.nil? ? (release.status == COMPLETED ? 1.0 : nil) : fraction.to_f
    { "platform" => "android", "versionCode" => code, "rollout" => rollout, "status" => release.status, "dryRun" => dry_run }
  end

  def self.say(log, message)
    log&.call(message)
  end

  private_class_method :promote_in_edit, :listing_fields, :release_notes, :draft_notes, :refuse_unseen_texts!, :newest_live_release, :refuse_repeated_notes!,
                       :save_listings, :refusing_rejections, :text_problems, :committed_text_problems,
                       :refuse_other_codes!, :refuse_serving_fallback!, :newer_live_releases, :drop_country_targeting,
                       :in_edit, :finish_edit, :in_review_behavior, :apply_status, :write_track, :result_for, :say

  # Extends a Supply::Client (play_production in ./Fastfile) so its
  # commit_current_edit! sends changesInReviewBehavior, which supply's own
  # commit (fastlane 2.242.0, supply/client.rb) cannot. It is supply's commit
  # without the rescue_changes_not_sent_for_review retry, which
  # PLAY_COMMIT_POLICY in ./Fastfile pins off: if that policy ever changes,
  # this module must change with it. ensure_active_edit! and call_google_api
  # are the client's own private methods.
  module CommitInReview
    def commit_current_edit!(changes_in_review_behavior:)
      ensure_active_edit!
      call_google_api do
        client.commit_edit(
          current_package_name,
          current_edit.id,
          changes_in_review_behavior: changes_in_review_behavior,
          changes_not_sent_for_review: Supply.config[:changes_not_sent_for_review]
        )
      end
      self.current_edit = nil
      self.current_package_name = nil
    end
  end
end
