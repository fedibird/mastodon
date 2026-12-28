# frozen_string_literal: true

# One inbox, one job. Wait for Undo to finish before Announce. DeliveryWorker
# treats non-retryable HTTP responses as final, not necessarily accepted.
# A transient failure retries this inbox from Undo. Other inboxes have
# their own jobs. Announce is sent only when the replacement is still the
# live local wrapper.
class ActivityPub::OrderedReboostDeliveryWorker
  class UndoNotDelivered < StandardError; end
  class AnnounceNotDelivered < StandardError; end

  include Sidekiq::Worker
  include Payloadable

  sidekiq_options queue: Reboost::ORDERED_DELIVERY_QUEUE, retry: 8

  sidekiq_retry_in { |_count, error| :kill if error.is_a?(Mastodon::DeliveryAttempt::Expired) }
  sidekiq_retries_exhausted { |msg| Mastodon::DeliveryAttempt.exhausted(msg) }

  def perform(operation_id, inbox_url)
    operation = ReboostOperation.find_by(id: operation_id)
    return if operation.nil? || operation.undo_payload.blank?

    unless Mastodon::DeliveryAttempt.current&.resume_announce?
      started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      delivered = ActivityPub::DeliveryWorker.new.perform(operation.undo_payload, operation.account_id, inbox_url)
      raise UndoNotDelivered, inbox_url unless delivered

      Reboost::Log.emit('undo_attempt_ok', operation_id: operation.id, inbox: inbox_url, milliseconds: elapsed_ms(started))
    end

    operation.reload
    status = Status.find_by(id: operation.new_status_id)
    return if %w(cancelled failed).include?(operation.state) || status.nil? || !status.local?
    return unless status.account_id == operation.account_id && status.reblog_of_id == operation.reblog_of_id

    options = { 'synchronize_followers' => !status.distributable?, 'announce_status_id' => status.id }
    announced = ActivityPub::DeliveryWorker.new.perform(announce_payload(status, inbox_url), status.account_id, inbox_url, options)
    raise AnnounceNotDelivered, inbox_url unless announced

    Reboost::Log.emit('announce_after_undo', operation_id: operation.id, inbox: inbox_url, milliseconds: elapsed_ms(started))
  end

  private

  def elapsed_ms(started)
    ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - started) * 1000).round
  end

  def announce_payload(status, inbox_url)
    software = Node.find_domain(Addressable::URI.parse(inbox_url).normalized_host.to_s.downcase)&.software_name
    Oj.dump(serialize_payload(ActivityPub::ActivityPresenter.from_status(status), ActivityPub::ActivitySerializer, signer: status.account, software: software))
  end
end
