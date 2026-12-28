# frozen_string_literal: true

class NotifyService < BaseService
  include Redisable

  def call(recipient, type, activity)
    @recipient    = recipient
    @activity     = activity
    @notification = Notification.new(account: @recipient, type: type, activity: @activity)

    return if recipient.user.nil? || blocked?

    create_notification!
    return if emoji_reaction_hidden?
    push_notification!
    push_to_conversation! if direct_message?
    send_email! if email_enabled?
  rescue ActiveRecord::RecordInvalid
    nil
  end

  # Retry delivery of a notification saved by a previous process, without
  # inserting another notification. A crash between save! and Push must not
  # be mistaken for a completed delivery just because the row now exists.
  # Push and email remain at-least-once until a durable per-channel outbox is
  # introduced; the existing row ID is reused for replay.
  def redeliver_existing!(notification)
    return if notification.nil? || !notification.persisted?

    @notification = notification
    @recipient = notification.account
    @activity = notification.activity
    return if @recipient.nil? || @activity.nil? || @recipient.user.nil? || blocked?
    return if emoji_reaction_hidden?

    push_notification!
    push_to_conversation! if direct_message?
    send_email! if email_enabled?
  end

  private

  def blocked_mention?
    FeedManager.instance.filter?(:mentions, @notification.mention.status, @recipient)
  end

  def blocked_status?
    return false if @activity.reblog_of_id.nil?

    # Recheck opt-in at execution time, including jobs queued before an unfollow.
    return true unless Follow.where(account: @recipient, target_account: @activity.account, notify_reblogs: true).exists?
    return true if @activity.reblog.nil?
    return true if @recipient.muting_conversation?(@activity.reblog.conversation)
    return true unless StatusPolicy.new(@recipient, @activity).show? && StatusPolicy.new(@recipient, @activity.reblog).show?

    FeedManager.instance.filter?(:status_notifications, @activity, @recipient)
  end

  def blocked_favourite?
    false
  end

  def blocked_follow?
    false
  end

  def blocked_reblog?
    false
  end

  def blocked_follow_request?
    false
  end

  def blocked_poll?
    false
  end

  def blocked_emoji_reaction?
    @recipient.muting?(@notification.from_account)
  end

  # The row stays so unmuting can show it again. Live delivery is skipped
  # while hide_reactions matches. Push and mail recheck at send time.
  def emoji_reaction_hidden?
    EmojiMutes::ReactionVisibility.hidden_notification?(@notification, @recipient.user)
  end

  def blocked_status_reference?
    FeedManager.instance.filter?(:status_references, @notification.status_reference.status, @recipient)
  end

  def blocked_scheduled_status?
    false
  end

  def blocked_followed?
    false
  end

  def following_sender?
    return @following_sender if defined?(@following_sender)
    @following_sender = @recipient.following?(@notification.from_account) || @recipient.requested?(@notification.from_account)
  end

  def newcommer_sender?
    return @newcommer_sender if defined?(@newcommer_sender)
    @newcommer_sender = @notification.from_account.newcommer?
  end

  def optional_non_follower?
    @recipient.user.settings.interactions['must_be_follower']  && !@notification.from_account.following?(@recipient)
  end

  def optional_non_following?
    !follow? && !follow_request? && @recipient.user.settings.interactions['must_be_following'] && !following_sender?
  end

  def optional_non_following_newcommer?
    !follow? && !follow_request? && @recipient.user.settings.interactions['must_be_following_newcommer'] && !following_sender? && newcommer_sender?
  end

  def optional_non_following_and_reference?
    status_reference? && @recipient.user.settings.interactions['must_be_following_reference'] && !following_sender?
  end

  def optional_non_direct_message?
    message? && @recipient.user.settings.interactions['must_be_dm_to_send_email'] && !@notification.target_status.direct_visibility?
  end

  def message?
    @notification.type == :mention
  end

  def follow?
    @notification.type == :follow
  end

  def follow_request?
    @notification.type == :follow_request
  end

  def status_reference?
    @notification.type == :status_reference
  end

  def direct_message?
    message? && @notification.target_status.direct_visibility?
  end

  def response_to_recipient?
    return false if @notification.target_status.in_reply_to_id.nil?

    # Using an SQL CTE to avoid unneeded back-and-forth with SQL server in case of long threads
    !Status.count_by_sql([<<-SQL.squish, id: @notification.target_status.in_reply_to_id, recipient_id: @recipient.id, sender_id: @notification.from_account.id, depth_limit: 100]).zero?
      WITH RECURSIVE ancestors(id, in_reply_to_id, mention_id, path, depth) AS (
          SELECT s.id, s.in_reply_to_id, m.id, ARRAY[s.id], 0
          FROM statuses s
          LEFT JOIN mentions m ON m.silent = FALSE AND m.account_id = :sender_id AND m.status_id = s.id
          WHERE s.id = :id
        UNION ALL
          SELECT s.id, s.in_reply_to_id, m.id, ancestors.path || s.id, ancestors.depth + 1
          FROM ancestors
          JOIN statuses s ON s.id = ancestors.in_reply_to_id
          /* early exit if we already have a mention matching our requirements */
          LEFT JOIN mentions m ON m.silent = FALSE AND m.account_id = :sender_id AND m.status_id = s.id AND s.account_id = :recipient_id
          WHERE ancestors.mention_id IS NULL AND NOT s.id = ANY(path) AND ancestors.depth < :depth_limit
      )
      SELECT COUNT(*)
      FROM ancestors
      JOIN statuses s ON s.id = ancestors.id
      WHERE ancestors.mention_id IS NOT NULL AND s.account_id = :recipient_id AND s.visibility = 3
    SQL
  end

  def from_staff?
    user = @notification.from_account.user
    @notification.from_account.local? && user.present? && user.moderation_staff?
  end

  def optional_non_following_and_direct?
    direct_message? &&
      @recipient.user.settings.interactions['must_be_following_dm'] &&
      !following_sender? &&
      !response_to_recipient?
  end

  def optional_non_following_newcommer_and_direct?
    direct_message? &&
      @recipient.user.settings.interactions['must_be_following_newcommer_dm'] &&
      !following_sender? &&
      newcommer_sender? &&
      !response_to_recipient?
  end

  def hellbanned?
    @notification.from_account.silenced? && !following_sender?
  end

  def from_self?
    @recipient.id == @notification.from_account.id
  end

  def domain_blocking?
    @recipient.domain_blocking?(@notification.from_account.domain) && !following_sender?
  end

  def blocked?
    blocked   = @recipient.suspended?                            # Skip if the recipient account is suspended anyway
    blocked ||= from_self? && !%i(poll scheduled_status followed).include?(@notification.type) # Skip for interactions with self

    return blocked if message? && from_staff?

    blocked ||= domain_blocking?                                 # Skip for domain blocked accounts
    blocked ||= @recipient.blocking?(@notification.from_account) # Skip for blocked accounts
    blocked ||= @recipient.muting_notifications?(@notification.from_account)
    blocked ||= hellbanned?                                      # Hellban
    blocked ||= optional_non_follower?                           # Options
    blocked ||= optional_non_following?                          # Options
    blocked ||= optional_non_following_newcommer?                # Options
    blocked ||= optional_non_following_and_reference?            # Options
    blocked ||= optional_non_following_and_direct?               # Options
    blocked ||= optional_non_following_newcommer_and_direct?     # Options
    blocked ||= conversation_muted?
    blocked ||= blocked_by_type?
    blocked
  end

  def blocked_by_type?
    case @notification.type
    when :update, :'admin.sign_up', :'admin.report'
      false
    else
      send("blocked_#{@notification.type}?")
    end
  end

  def conversation_muted?
    if @notification.target_status
      @recipient.muting_conversation?(@notification.target_status.conversation)
    else
      false
    end
  end

  def create_notification!
    unless @notification.type == :reblog || (@notification.type == :status && @activity.reblog_of_id.present?)
      @notification.save!
      return
    end

    # Serialize by recipient and wrapper, never by original status. A new
    # boost must be able to notify again. Fanout stays outside the lock.
    lock_key = Digest::SHA256.digest("boost-notification:#{@recipient.id}:#{@activity.id}").unpack1('q>')
    Notification.transaction(requires_new: true) do
      Notification.connection.execute("SELECT pg_advisory_xact_lock(#{lock_key})")

      # Keep the separate :status validation for follower notifications.
      reuse_reblog_notification! if @notification.type == :reblog
      @notification.save! if @notification.new_record?
    end
  end

  def push_notification!
    return if @notification.activity.nil?

    redis.publish("timeline:#{@recipient.id}", Oj.dump(event: :notification, payload: InlineRenderer.render(@notification, @recipient, :notification)))
    send_push_notifications!
  end

  def push_to_conversation!
    return if @notification.activity.nil?
    AccountConversation.add_status(@recipient, @notification.target_status)
  end

  def send_push_notifications!
    subscriptions_ids = ::Web::PushSubscription.where(user_id: @recipient.user.id)
                                               .select { |subscription| subscription.pushable?(@notification) }
                                               .map(&:id)

    ::Web::PushNotificationWorker.push_bulk(subscriptions_ids) do |subscription_id|
      [subscription_id, @notification.id]
    end
  end

  def send_email!
    return if @notification.activity.nil? || optional_non_direct_message?
    NotificationMailer.public_send(@notification.type, @recipient, @notification).deliver_later(wait: 2.minutes)
  end

  def email_enabled?
    return false if %i(update admin.sign_up admin.report).include?(@notification.type)

    @recipient.user.settings.notification_emails[@notification.type.to_s]
  end

  # A crash after save! can leave notified_at unset. Reuse the ID (including
  # legacy reblogs) while allowing interrupted Push delivery to resume.
  def reuse_reblog_notification!
    existing = Notification.uncached do
      Notification.find_by(account: @recipient, activity: @activity, type: ['reblog', nil])
    end
    @notification = existing if existing
  end
end
