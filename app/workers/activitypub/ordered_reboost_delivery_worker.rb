# frozen_string_literal: true

# One inbox, one job. Only a 2xx Undo permits Announce. Transient failures
# raise so Sidekiq retries the unfinished step. Other inboxes have
# their own jobs. Announce is sent only when the replacement is still the
# live local wrapper.
class ActivityPub::OrderedReboostDeliveryWorker
  class UndoNotDelivered < StandardError; end
  class AnnounceNotDelivered < StandardError; end

  include Sidekiq::Worker
  include Payloadable

  sidekiq_options queue: 'push', retry: 8

  def perform(operation_id, inbox_url)
    operation = ReboostOperation.find_by(id: operation_id)
    return if operation.nil? || operation.undo_payload.blank?

    started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    key = "reboost:undo_accepted:#{operation.id}:#{Digest::SHA256.hexdigest(inbox_url)}"
    resumed = RedisConfiguration.with { |redis| redis.get(key) == '1' }
    return unless resumed || accept_undo(operation, inbox_url, started)

    begin
      deliver_announce(operation, inbox_url, started, resumed)
    rescue StandardError
      # A repeated Undo can return 404/410 after successful removal. Keep
      # progress only for failed pairs, beyond the eight normal retries.
      RedisConfiguration.with { |redis| redis.set(key, '1', ex: 1.day.to_i) }
      raise
    end
  end

  private

  def accept_undo(operation, inbox_url, started)
    delivered = ActivityPub::DeliveryWorker.new.perform_for_reboost(operation.undo_payload, operation.account_id, inbox_url)
    if delivered == :rejected
      Reboost::Log.emit('undo_rejected', operation_id: operation.id)
      return false
    end

    raise UndoNotDelivered, inbox_url unless delivered == :accepted

    Reboost::Log.emit('undo_attempt_ok', operation_id: operation.id, inbox: inbox_url, milliseconds: elapsed_ms(started))
    true
  end

  def deliver_announce(operation, inbox_url, started, resumed)
    operation.reload
    status = Status.find_by(id: operation.new_status_id)
    return if %w(cancelled failed).include?(operation.state) || status.nil? || !status.local?
    return unless status.account_id == operation.account_id && status.reblog_of_id == operation.reblog_of_id

    options = { 'synchronize_followers' => !status.distributable?, 'announce_status_id' => status.id }
    announced = ActivityPub::DeliveryWorker.new.perform_for_reboost(announce_payload(status, inbox_url), status.account_id, inbox_url, options)
    return Reboost::Log.emit('announce_rejected', operation_id: operation.id) if announced == :rejected

    raise AnnounceNotDelivered, inbox_url unless announced == :accepted

    Reboost::Log.emit('announce_after_undo', operation_id: operation.id, inbox: inbox_url, resumed: resumed, milliseconds: elapsed_ms(started))
  end

  def elapsed_ms(started)
    ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - started) * 1000).round
  end

  def announce_payload(status, inbox_url)
    software = Node.find_domain(Addressable::URI.parse(inbox_url).normalized_host.to_s.downcase)&.software_name
    Oj.dump(serialize_payload(ActivityPub::ActivityPresenter.from_status(status), ActivityPub::ActivitySerializer, signer: status.account, software: software))
  end
end
