# frozen_string_literal: true

class Reboost::RemoteApplyWorker
  include Sidekiq::Worker
  include Redisable
  include Lockable

  sidekiq_options queue: 'pull', retry: 5

  def perform(hold_id)
    # perform_at runs inline in tests. A reschedule must not enter this method again
    # on the same thread, or a frozen clock (travel) retries the lock forever.
    return if Thread.current[:reboost_remote_apply]

    # Only the lock identity is valid before waiting. Do not cache a hold
    # or decide to reschedule while the inbox may still be consuming it.
    preview = RemoteReboostHold.uncached { RemoteReboostHold.find_by(id: hold_id) }
    return if preview.nil?

    with_redis_lock(Reboost::AnnounceLock.key(preview.account_id, preview.reblog_of_id)) do
      hold = RemoteReboostHold.uncached { RemoteReboostHold.find_by(id: hold_id) }
      return if hold.nil?
      return if reschedule_if_early(hold)

      ActivityPub::Activity::Announce.finish_replaced_status!(hold)
      uri = hold.activity_uri
      if hold.account.suspended? || hold.account.local? || hold.payload['id'] != uri
        hold.destroy!
        return
      end

      activity = ActivityPub::Activity::Announce.new(hold.payload, hold.account, **apply_options(hold))
      Thread.current[:reboost_apply_running] = true
      activity.perform
      if activity.retry_hold
        defer_retry!(hold)
        return
      end

      RemoteReboostHold.where(id: hold.id, activity_uri: uri).delete_all
    end
  ensure
    Thread.current[:reboost_apply_running] = false
  end

  private

  def apply_options(hold)
    stored = hold.delivery_options || {}
    options = {
      applying_hold: true,
      expected_original_id: hold.reblog_of_id,
      delivery: stored.fetch('delivery', true),
      override_timestamps: stored.fetch('override_timestamps', true),
    }
    recipient_ids = RemoteReboostHold.recipient_ids(stored)
    options[:delivered_to_account_ids] = recipient_ids if recipient_ids.any?
    options[:delivered_to_account_id] = recipient_ids.first if recipient_ids.any?
    relay_id = stored['relayed_through_account_id']
    options[:relayed_through_account] = Account.find_by(id: relay_id) if relay_id
    options
  end

  # The removal lock is still busy. Keep this hold and queue one later run.
  # apply_enqueued_at stays empty when that queue call raises.
  def defer_retry!(hold)
    later = 2.seconds.from_now
    hold.update!(available_at: later, apply_enqueued_at: nil)
    Thread.current[:reboost_remote_apply] = true
    raise Reboost::DeliveryResume::EnqueueRejected unless self.class.perform_at(later, hold.id)

    hold.update!(apply_enqueued_at: Time.current)
  ensure
    Thread.current[:reboost_remote_apply] = false
  end

  def reschedule_if_early(hold)
    remaining = ReboostCooldown.remaining_seconds(hold.account_id, hold.reblog_of_id)
    return false unless remaining.positive?
    # A committed wrapper's unfinished fanout must not wait for another boost.
    return false if Status.exists?(account_id: hold.account_id, reblog_of_id: hold.reblog_of_id, uri: hold.activity_uri)

    later = [hold.available_at, remaining.seconds.from_now].max
    Thread.current[:reboost_remote_apply] = true
    raise Reboost::DeliveryResume::EnqueueRejected unless self.class.perform_at(later, hold.id)

    true
  ensure
    Thread.current[:reboost_remote_apply] = false
  end
end
