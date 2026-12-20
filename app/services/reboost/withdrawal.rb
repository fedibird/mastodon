# frozen_string_literal: true

# A manual unreblog can finish before the next request reaches Placement.
# Keep the exact Undo while the wrapper still has its original audience.
class Reboost::Withdrawal
  include Lockable
  include Redisable
  include Payloadable

  def self.undo_inboxes(status)
    return StatusReachFinder.new(status, unsafe: true).inboxes unless status.limited_visibility?

    # Distribution uses each mentioned actor's own inbox for limited posts.
    # Never broadcast an embedded limited Announce to all followers.
    Account.remote.joins(:mentions).merge(status.mentions).reorder(nil).distinct.pluck(:inbox_url).compact_blank
  end

  def self.finish!(operation_id)
    operation = ReboostOperation.find_by(id: operation_id, state: 'withdrawing')
    return unless operation

    new(operation.account, operation.reblog_of_id).finish!(operation)
  end

  def initialize(account, original_id)
    @account = account
    @original_id = original_id.to_i
  end

  def call
    operation = nil
    with_redis_lock(lock_name) do
      status = @account.statuses.find_by(reblog_of_id: @original_id)
      yield status # Authorize the exact wrapper before changing any state.
      Reboost::Placement.cancel_pending!(@account, @original_id)
      operation = record!(status) if status
    end

    RemovalWorker.perform_async(operation.old_status_id, 'withdrawal_id' => operation.id) if operation
  end

  def finish!(operation)
    with_redis_lock(lock_name) do
      return unless operation.reload.state == 'withdrawing'

      status = Status.unscoped.find_by(id: operation.old_status_id, account_id: @account.id, reblog_of_id: @original_id)
      if status && status.deleted_at.nil?
        operation.update!(state: 'cancelled', completed_at: Time.current, undo_payload: nil, undo_inboxes: [])
        return
      end

      RemoveStatusService.new.call(status, skip_remote: true) if status
      operation.update!(state: 'cancelled', completed_at: Time.current, removal_finished_at: Time.current)
      Reboost::UndoDelivery.enqueue!(operation)
    end
  end

  private

  def lock_name
    "reboost:#{@account.id}:#{@original_id}"
  end

  def record!(status)
    inboxes = self.class.undo_inboxes(status)
    payload = Oj.dump(serialize_payload(status, ActivityPub::UndoAnnounceSerializer, signer: @account))
    ApplicationRecord.transaction do
      status.discard!
      ReboostOperation.create!(
        account: @account,
        reblog_of_id: @original_id,
        old_status_id: status.id,
        state: 'withdrawing',
        error_code: 'unreblogged',
        removal_started_at: Time.current,
        undo_payload: payload,
        undo_inboxes: inboxes
      )
    end
  end
end
