# frozen_string_literal: true

class ActivityPub::Activity::Announce < ActivityPub::Activity
  attr_reader :retry_hold

  def perform
    return reject_payload! unless @json['id'].is_a?(String) && @json['id'].present?
    return reject_payload! if @account.suspended?
    return reject_payload! if delete_arrived_first?(@json['id']) || !related_to_local_activity?
    return reject_payload! if ReboostAnnounceState.superseded?(@account.id, @json['id'])

    @original_status = status_from_object
    return reject_payload! if @original_status.nil? || !announceable?(@original_status)

    return reject_payload! if @options[:applying_hold] && @original_status.id != @options[:expected_original_id]

    # A persisted hold already identifies the original. Its worker holds the
    # pair lock, and a concurrent Undo can find the hold and use that lock.
    run = proc do
      return reject_payload! if ReboostAnnounceState.superseded?(@account.id, @json['id'])

      return reject_payload! if activity_bound_elsewhere?

      @status = Status.find_by(account: @account, reblog: @original_status)
      return reject_payload! unless valid_candidate?
      finish_prior_delivery! if @status && @status.uri != @json['id']
      return if held_for_pending_removal?

      if @status.nil?
        accept_or_hold_new_announce!
      else
        receive_another_announce!
      end
    end

    if @options[:applying_hold]
      run.call
    else
      with_redis_lock(Reboost::AnnounceLock.activity_key(@account.id, @json['id'])) do
        with_redis_lock(Reboost::AnnounceLock.key(@account.id, @original_status.id), &run)
      end
    end

    @status
  end

  private

  # A single actor's activity id names a single original, including while
  # the activity is waiting for a future slot and has no Status yet.
  def activity_bound_elsewhere?
    ReboostAnnounceState.where(account_id: @account.id, uri: @json['id']).where.not(reblog_of_id: @original_status.id).exists? ||
      RemoteReboostHold.where(account_id: @account.id, activity_uri: @json['id']).where.not(reblog_of_id: @original_status.id).exists?
  end

  # Do not let a newer activity overwrite the only recovery record of a
  # saved wrapper. The original lock is held and the two audiences stay apart.
  def finish_prior_delivery!
    hold = RemoteReboostHold.find_by(account_id: @account.id, reblog_of_id: @original_status.id, activity_uri: @status.uri)
    return unless hold

    Reboost::RemoteApplyWorker.new.perform(hold.id)
    raise Mastodon::RaceConditionError if RemoteReboostHold.exists?(id: hold.id)
  end

  def reject_payload!
    Reboost::Log.emit('remote_rejected', account_id: @account.id)
    nil
  end

  # Undo removes the wrapper and leaves the cooldown. A new id during that
  # window is held, the same as a second id while the first wrapper remains.
  def accept_or_hold_new_announce!
    return if deliver_known_hold!

    # Undo changes state, but keeps the last accepted publication time.
    # Do not revive an unseen, older activity after the wrapper is gone.
    latest = ReboostAnnounceState.where(account_id: @account.id, reblog_of_id: @original_status.id).maximum(:published_at)
    if latest && (!parsed_published || parsed_published <= latest)
      ReboostAnnounceState.supersede!(@account.id, @json['id'], reblog_of_id: @original_status.id)
      return
    end

    return accept_new_announce! if @options[:applying_hold]

    remaining = ReboostCooldown.remaining_seconds(@account.id, @original_status.id)
    if remaining.positive?
      hold_newer_announce!(parsed_published)
      return
    end

    return if defer_to_open_hold?(parsed_published)

    # The very first Announce can also fail after Status has committed.
    remember_direct_replacement!
    accept_new_announce!
  end

  def accept_new_announce!
    process_status unless @status&.uri == @json['id']
    finish_accepted_announce!
  end

  # The wrapper, activity and cooldown were committed together. Only
  # delivery remains to be resumed, without extending the cooldown.
  def finish_accepted_announce!
    hold = current_hold
    adopt_open_hold!(hold) if hold && @consumed_hold.nil?
    hold = @consumed_hold || hold
    if hold&.activity_uri == @json['id']
      deliver_held_announce!(hold)
    else
      distribute(@status)
    end
    expire_queue_action
    consume_open_hold!
  end

  def deliver_held_announce!(hold)
    options = hold.delivery_options || {}
    if options['prepared_at'].blank?
      prepare_held_delivery!(@status)
      remember_hold_mark!(hold, 'prepared_at')
    end
    hold.reload
    return if hold.delivery_options['distribution_enqueued_at'].present?

    raise Reboost::DeliveryResume::EnqueueRejected if deliver_followers?(@status) && !distribute_to_followers(@status)
    remember_hold_mark!(hold, 'distribution_enqueued_at')
  end

  def prepare_held_delivery!(status)
    crawl_links(status)
    return unless @options[:delivery]

    notify_about_reblog(status) if reblog_of_local_account?(status) && !reblog_by_following_group_account?(status)
    notify_about_mentions(status)
  end

  def deliver_followers?(status)
    @options[:delivery] && (@options[:override_timestamps] || status.within_realtime_window?)
  end

  def remember_hold_mark!(hold, key)
    hold.with_lock do
      hold.update!(delivery_options: (hold.delivery_options || {}).merge(key => Time.current.iso8601))
    end
  end

  def current_hold
    return @consumed_hold if @consumed_hold&.activity_uri == @json['id']

    RemoteReboostHold.find_by(account_id: @account.id, reblog_of_id: @original_status.id, activity_uri: @json['id'])
  end

  def stamp_remote_cooldown_once!
    return if ReboostCooldown.remaining_seconds(@account.id, @original_status.id).positive?

    ReboostCooldown.stamp!(@account.id, @original_status.id)
  end

  def receive_another_announce!
    if @status&.uri == @json['id'] && (current_hold || @options[:applying_hold])
      resume_saved_delivery!
      return
    end

    return postprocess_audience_and_deliver if @status.uri == @json['id'] && @options[:delivered_to_account_id].present?
    return if @status.uri == @json['id']
    return if deliver_known_hold!

    incoming = parsed_published
    current = ReboostAnnounceState.current_for(@account.id, @original_status.id)&.published_at || @status.created_at
    unless incoming && current && incoming > current
      ReboostAnnounceState.supersede!(@account.id, @json['id'], reblog_of_id: @original_status.id)
      return
    end

    if ReboostCooldown.remaining_seconds(@account.id, @original_status.id).positive?
      hold_newer_announce!(incoming)
      return
    end

    return if defer_to_open_hold?(incoming)

    replace_announce!
  rescue Mastodon::RaceConditionError
    hold_newer_announce!(parsed_published)
  end

  # A retry can bring additional inboxes after the wrapper was saved.
  # Record silent mentions before fanout, or target only the new inbox
  # when the original fanout has already been queued.
  def resume_saved_delivery!
    hold = current_hold
    if hold
      adopt_open_hold!(hold)
      Array(@options[:delivered_to_account_ids]).each do |recipient_id|
        next if @status.mentions.exists?(account_id: recipient_id)

        if hold.delivery_options['distribution_enqueued_at'].present?
          @options[:delivered_to_account_id] = recipient_id
          postprocess_audience_and_deliver
        else
          @status.mentions.create!(account_id: recipient_id, silent: true)
        end
      end
    end

    finish_accepted_announce!
  end

  def replace_announce!
    remember_direct_replacement!
    begin
      accept_new_announce!
    rescue StandardError => e
      # The apply worker retries a busy removal itself. Clearing the timestamp
      # here would make that rescue enqueue another inline run.
      mark_direct_replacement_retryable! unless e.is_a?(Mastodon::RaceConditionError) && @options[:applying_hold]
      raise
    end
  end

  # The incoming Announce is recoverable before the old boost is deleted.
  # apply_enqueued_at stays empty until a worker enqueue returns. A stop
  # before that return leaves the row visible to the scheduler. The
  # actor+original lock keeps that worker behind the inline attempt.
  def remember_direct_replacement!
    return if @json['id'].blank?

    existing = RemoteReboostHold.find_by(account_id: @account.id, reblog_of_id: @original_status.id)
    if existing
      return if existing.activity_uri == @json['id']

      ReboostAnnounceState.supersede!(@account.id, existing.activity_uri, reblog_of_id: @original_status.id)
      existing.destroy!
    end

    RemoteReboostHold.create!(
      account: @account,
      reblog_of: @original_status,
      activity_uri: @json['id'],
      published_at: parsed_published,
      available_at: Time.current,
      payload: @json.is_a?(Hash) ? @json.deep_stringify_keys : {},
      delivery_options: RemoteReboostHold.normalize_delivery_options(
        'delivery' => @options[:delivery] == true,
        'override_timestamps' => @options[:override_timestamps] == true,
        'delivered_to_account_id' => @options[:delivered_to_account_id],
        'relayed_through_account_id' => @options[:relayed_through_account]&.id
      )
    )
  end

  def mark_direct_replacement_retryable!
    hold = RemoteReboostHold.find_by(account_id: @account.id, reblog_of_id: @original_status.id, activity_uri: @json['id'])
    hold&.update!(apply_enqueued_at: nil)
  end

  # A removal can discard the old wrapper and then lose the distribution lock.
  # The row is invisible to the default scope, so the next attempt has to
  # finish that removal before it creates a replacement.
  def held_for_pending_removal?
    return false if @status.present?

    pending = Status.unscoped.where(account_id: @account.id, reblog_of_id: @original_status.id).where.not(deleted_at: nil)
    return false unless pending.exists?

    pending.find_each { |row| finish_discarded!(row) }
    false
  rescue Mastodon::RaceConditionError
    hold_newer_announce!(parsed_published)
    true
  end

  def finish_discarded!(discarded)
    if discarded.reported?
      RemoveStatusService.new.call(discarded, skip_remote: true, preserve: true)
      Reboost::RetainedCount.release!(@original_status, discarded)
    else
      RemoveStatusService.new.call(discarded, skip_remote: true, immediate: true)
    end
  end

  # A redelivery of the held id keeps that id even when published is missing.
  # The stored payload is used whether or not the old wrapper is still present.
  # Inside the cooldown the hold stays. After it, that payload is applied once.
  def deliver_known_hold!
    return false if @options[:applying_hold]

    hold = RemoteReboostHold.find_by(account_id: @account.id, reblog_of_id: @original_status.id)
    return false unless hold&.activity_uri == @json['id']

    if ReboostCooldown.remaining_seconds(@account.id, @original_status.id).positive?
      hold_newer_announce!(hold.published_at)
      return true
    end

    adopt_open_hold!(hold)
    @json = hold.payload.deep_stringify_keys.with_indifferent_access
    @object = @json['object']
    return true unless valid_candidate?(stored: true)

    if @status
      replace_announce!
    else
      accept_new_announce!
    end
    true
  end

  # The cooldown can be over while the newest Announce is still waiting.
  # An older id must not take its place, and a newer id ends that hold.
  def defer_to_open_hold?(incoming)
    return false if @options[:applying_hold]

    hold = RemoteReboostHold.find_by(account_id: @account.id, reblog_of_id: @original_status.id)
    return false if hold.nil?

    if hold.activity_uri == @json['id']
      adopt_open_hold!(hold)
      return false
    end

    if incoming && (hold.published_at.nil? || incoming > hold.published_at)
      ReboostAnnounceState.supersede!(@account.id, hold.activity_uri, reblog_of_id: @original_status.id)
      hold.destroy!
      return false
    end

    ReboostAnnounceState.supersede!(@account.id, @json['id'], reblog_of_id: @original_status.id)
    true
  end

  # A fetch of the held id must keep the inboxes and delivery flag already stored.
  # The hold stays until that accept commits, so a failed accept can still be applied.
  def adopt_open_hold!(hold)
    incoming = {
      'delivery' => @options[:delivery] == true,
      'override_timestamps' => @options[:override_timestamps] == true,
      'delivered_to_account_id' => @options[:delivered_to_account_id],
      'relayed_through_account_id' => @options[:relayed_through_account]&.id,
    }
    merged = RemoteReboostHold.merge_delivery_options(hold.delivery_options, incoming)
    hold.update!(delivery_options: merged)
    apply_merged_delivery!(merged)
    @consumed_hold = hold
  end

  def apply_merged_delivery!(merged)
    ids = Array(merged['delivered_to_account_ids']).compact
    @options[:delivery] = merged['delivery'] == true
    @options[:override_timestamps] = merged['override_timestamps'] == true
    @options[:delivered_to_account_ids] = ids
    @options[:delivered_to_account_id] = ids.first
    relay_id = merged['relayed_through_account_id']
    @options[:relayed_through_account] = Account.find_by(id: relay_id) if relay_id.present?
  end

  def consume_open_hold!
    return if @consumed_hold.nil?

    RemoteReboostHold.where(id: @consumed_hold.id, activity_uri: @json['id']).delete_all
    @consumed_hold = nil
  end

  def hold_newer_announce!(published)
    @retry_hold = true if @options[:applying_hold]
    available_at = Time.current + ReboostCooldown.remaining_seconds(@account.id, @original_status.id).seconds
    RemoteReboostHold.store!(
      @account.id,
      @original_status.id,
      @json['id'],
      published,
      @json.is_a?(Hash) ? @json.deep_stringify_keys : {},
      available_at,
      delivery_options: {
        'delivery' => @options[:delivery] == true,
        'override_timestamps' => @options[:override_timestamps] == true,
        'delivered_to_account_id' => @options[:delivered_to_account_id],
        'relayed_through_account_id' => @options[:relayed_through_account]&.id,
      }
    )
    Reboost::Log.emit('remote_held', account_id: @account.id, status_id: @original_status.id)
  end

  def remember_current_announce!
    ReboostAnnounceState.remember_current!(@account.id, @original_status.id, @json['id'], parsed_published || @status&.created_at)
  end

  def parsed_published
    raw = @json['published']
    return if raw.blank?

    Time.zone.parse(raw.to_s)
  rescue ArgumentError, TypeError
    nil
  end

  # A replacement must be valid before it displaces a queued activity or
  # removes the visible wrapper. Only that wrapper's unique pair is expected
  # to collide. Validate again on save inside the replacement transaction.
  def valid_candidate?(stored: false)
    return true if @status&.uri == @json['id']
    return true if !stored && !@options[:applying_hold] && current_hold

    prepare_status
    candidate = Status.new(@params)
    valid = candidate.valid?
    return false if candidate.expired? || candidate.reblog_of_id != @original_status.id
    return true if valid

    @status.present? && candidate.errors.attribute_names == [:reblog] && candidate.errors.of_kind?(:reblog, :taken)
  end

  def prepare_status
    @mentions = []
    @params   = {}

    process_status_params
    process_expiry_params
    process_audience
  end

  def process_status
    prepare_status unless @params
    previous = @status
    ApplicationRecord.transaction do
      previous&.discard!
      @status = Status.create!(@params)
      attach_mentions(@status)
      if previous
        ReboostAnnounceState.supersede!(@account.id, previous.uri, reblog_of_id: @original_status.id) if previous.uri.present?
        finish_discarded!(previous)
        @original_status.association(:status_stat).reset
      end
      remember_current_announce!
      stamp_remote_cooldown_once!
    end

    @original_status.tags.each do |tag|
      tag.use!(@account)
    end

    Trends.register!(@status)
  end

  def process_status_params
    @params = begin
      {
        account: @account,
        reblog: @original_status,
        uri: @json['id'],
        created_at: @json['published'],
        override_timestamps: @options[:override_timestamps],
        visibility: visibility_from_audience_with_correction,
        expires_at: @json['expiry'],
        expires_action: :mark,
        fetch: !@options[:delivery],
      }
    end
  end

  def process_expiry_params
    values = [@json['expiry']]
    values << @object['expiry'] if @object.is_a?(Hash)
    deadlines = values.compact.map { |value| Time.iso8601(value) }
    return if deadlines.empty?

    expiry = deadlines.min
    @params[:expires_at] = expiry
    @params[:expired_at] = expiry if expiry <= Time.current + PostStatusService::MIN_EXPIRE_OFFSET
  rescue ArgumentError, TypeError
    @params[:expired_at] = Time.current
  end

  def attach_mentions(status)
    @mentions.each do |mention|
      mention.status = status
      mention.save
    end
  end

  def expire_queue_action
    @status.status_expire.queue_action if expires_soon?
  end

  def expires_soon?
    expires_at = @status&.status_expire&.expires_at
    expires_at.present? && expires_at <= Time.now.utc + PostStatusService::MIN_SCHEDULE_OFFSET
  end

  def announceable?(status)
    return false if status.ap_page? || status.expired? || status.account.suspended? || ExternalBridge::ProjectionPrivacy.private_status?(status)

    status.account_id == @account.id || (@account.group? && dereferenced?) || status.distributable? || status.account.mutual?(@account)
  end

  def related_to_local_activity?
    fetch? || followed_by_local_accounts? || requested_through_relay? || reblog_of_local_status?
  end

  def requested_through_relay?
    super || Relay.find_by(inbox_url: @account.inbox_url)&.enabled?
  end

  def reblog_of_local_status?
    ActivityPub::TagManager.instance.local_uri?(object_uri) && status_from_uri(object_uri)&.account&.local?
  end
end
