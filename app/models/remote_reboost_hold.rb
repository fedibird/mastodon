# frozen_string_literal: true

class RemoteReboostHold < ApplicationRecord
  belongs_to :account
  belongs_to :reblog_of, class_name: 'Status'

  def self.store!(account_id, reblog_of_id, uri, published_at, payload, available_at, delivery_options: {}) # rubocop:disable Metrics/ParameterLists
    row = find_or_initialize_by(account_id: account_id, reblog_of_id: reblog_of_id)
    if row.new_record?
      row.assign_attributes(
        activity_uri: uri,
        published_at: published_at,
        available_at: available_at,
        payload: payload,
        delivery_options: normalize_delivery_options(delivery_options)
      )
      row.save!
      row.schedule_apply!
      return row
    end

    if uri == row.activity_uri
      row.update!(delivery_options: merge_delivery_options(row.delivery_options, delivery_options))
      row.schedule_apply! if row.apply_enqueued_at.nil?
      return row
    end

    # The caller holds the actor+original announce lock. An id that loses to
    # the held Announce must not be acceptable after that hold is gone.
    if published_at.nil? || (row.published_at && published_at <= row.published_at)
      ReboostAnnounceState.supersede!(account_id, uri, reblog_of_id: reblog_of_id)
      return row
    end

    replaced = row.activity_uri
    transaction do
      row.update!(activity_uri: uri, published_at: published_at, payload: payload, delivery_options: normalize_delivery_options(delivery_options))
      ReboostAnnounceState.supersede!(account_id, replaced, reblog_of_id: reblog_of_id) if replaced.present?
    end
    row.schedule_apply! if row.apply_enqueued_at.nil?
    row
  end

  # Mark the enqueue only once the client has accepted the job. A job
  # recorded before the deadline may need another attempt once it is due.
  def schedule_apply!
    # perform_at is inline in tests. A hold that is already being applied must
    # not start that run again; the worker queues its own later retry.
    return if Thread.current[:reboost_apply_running]

    raise Reboost::DeliveryResume::EnqueueRejected unless Reboost::RemoteApplyWorker.perform_at(available_at, id)

    self.class.where(id: id, activity_uri: activity_uri, available_at: available_at).update_all(apply_enqueued_at: Time.current)
  end

  # Same Announce id only. A later fetch cannot downgrade a delivery or drop
  # an inbox that already received this id. A different id stores its own options.
  def self.merge_delivery_options(current, incoming)
    current = stringify_options(current)
    incoming = stringify_options(incoming)
    merged = current.merge(incoming)
    merged['delivery'] = true if current['delivery'] == true || incoming['delivery'] == true
    merged['override_timestamps'] = true if current['override_timestamps'] == true || incoming['override_timestamps'] == true
    merged['delivered_to_account_ids'] = recipient_ids(current, incoming)
    merged.delete('delivered_to_account_id')
    merged['relayed_through_account_id'] = incoming['relayed_through_account_id'].presence || current['relayed_through_account_id']
    merged
  end

  def self.normalize_delivery_options(incoming)
    incoming = stringify_options(incoming)
    incoming['delivered_to_account_ids'] = recipient_ids(incoming)
    incoming.delete('delivered_to_account_id')
    incoming
  end

  def self.recipient_ids(*hashes)
    ids = hashes.flat_map { |hash| Array(hash['delivered_to_account_ids']) + Array(hash['delivered_to_account_id']) }.compact.uniq
    return [] if ids.empty?

    # A hold can outlive its inbox owners. Preserve the original order when
    # selecting the primary recipient for both redelivery and worker retries.
    ids.map(&:to_i) & Account.local.where(id: ids).pluck(:id)
  end

  def self.stringify_options(options)
    options.is_a?(Hash) ? options.stringify_keys : {}
  end

  def self.schedule_outstanding!(now = Time.current)
    due = where('apply_enqueued_at IS NULL OR (available_at <= ? AND (apply_enqueued_at < available_at OR apply_enqueued_at <= ?))',
                now, now - 5.minutes)
    due.find_each(batch_size: 100) do |hold|
      hold.schedule_apply!
    rescue StandardError => e
      Reboost::Log.emit('remote_enqueue_failed', hold_id: hold.id, error: e.class.name)
    end
  end
end
