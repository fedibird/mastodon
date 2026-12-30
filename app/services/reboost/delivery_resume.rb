# frozen_string_literal: true

class Reboost::DeliveryResume
  include Redisable
  include Lockable

  # One lease covers typical queue lag and fan-out. A duplicate
  # run takes the same operation lock and checks the terminal state again.
  ENQUEUE_LEASE = 5.minutes
  class EnqueueRejected < StandardError; end

  def self.resume!(operation)
    new.resume!(operation)
  end

  def self.resume_outstanding!
    new.resume_outstanding!
  end

  def self.enqueue_federation!(operation)
    new.enqueue_federation!(operation)
  end

  # A federating row is the record that delivery was not finished. The
  # timestamps are written only after the matching enqueue returns, so a
  # raised enqueue stays eligible for this pass.
  def self.deliverable_replacement?(operation)
    operation&.state == 'federating' && operation.new_status_id.present? && operation.removal_finished_at.present?
  end

  def resume!(operation)
    return if operation.nil?

    operation.reload
    return unless self.class.deliverable_replacement?(operation)

    status = Status.find_by(id: operation.new_status_id)
    enqueue_home!(operation, status) if status
    enqueue_notification!(operation, status) if status
    enqueue_federation!(operation)
  end

  # find_each walks every matching row, 100 at a time. One row that cannot
  # take its lock does not stop the rows after it.
  def resume_outstanding!
    ready = ReboostOperation.where(state: 'federating').where.not(new_status_id: nil).where.not(removal_finished_at: nil)
    ready.where('local_enqueued_at IS NULL OR notification_enqueued_at IS NULL OR federation_enqueued_at IS NULL OR federation_enqueued_at < ?', ENQUEUE_LEASE.ago).find_each(batch_size: 100) do |operation|
      resume!(operation)
    rescue StandardError
      next
    end
    resume_stranded_pending!
    resume_withdrawals!
    resume_unsent_undos!
  end

  def resume_withdrawals!
    ReboostOperation.where(state: 'withdrawing').where('updated_at < ?', ENQUEUE_LEASE.ago).find_each(batch_size: 100) do |operation|
      jid = RemovalWorker.perform_async(operation.old_status_id, 'withdrawal_id' => operation.id)
      operation.touch if jid.present?
    rescue StandardError
      next
    end
  end

  # A terminal row keeps a payload only when that Undo is still owed.
  # This pass sends it. A newer boost of the same post does not clear it.
  def resume_unsent_undos!
    ReboostOperation.where(state: %w(cancelled failed), undo_enqueued_at: nil).where.not(undo_payload: [nil, '']).find_each(batch_size: 100) do |operation|
      Reboost::UndoDelivery.settle!(operation)
    rescue StandardError
      next
    end
  end

  # The same resume worker used after a 202 applies the disabled, cooldown,
  # and cancel transitions. One row's error does not stop the later rows.
  def resume_stranded_pending!
    ReboostOperation.where(state: 'pending').where('updated_at < ?', 30.seconds.ago).find_each(batch_size: 100) do |operation|
      Reboost::ResumeWorker.new.perform(operation.id)
    rescue StandardError
      next
    end
  end

  def enqueue_home!(operation, status)
    return if operation.nil? || status.nil?

    with_redis_lock("reboost:local_enqueue:#{operation.id}") do
      operation.reload
      return if operation.local_enqueued_at.present?

      raise EnqueueRejected unless DistributionWorker.perform_async(status.id)
      operation.update!(local_enqueued_at: Time.current)
    end
  end

  # The timestamp is written only after the enqueue returns, so a raised
  # notification call stays eligible for the next pass and is not sent twice.
  def enqueue_notification!(operation, reblog)
    return if operation.nil?

    original = Status.find_by(id: operation.reblog_of_id)
    notify = reblog.present? && original&.account&.local? && !reblog.account.group?

    with_redis_lock("reboost:notification_enqueue:#{operation.id}") do
      operation.reload
      return if operation.notification_enqueued_at.present?

      if notify
        raise EnqueueRejected unless LocalNotificationWorker.perform_async(original.account_id, reblog.id, reblog.class.name, 'reblog')
      end
      operation.update!(notification_enqueued_at: Time.current)
    end
  end

  def enqueue_federation!(operation)
    return if operation.nil?

    with_redis_lock("reboost:federation_enqueue:#{operation.id}") do
      operation.reload
      return unless self.class.deliverable_replacement?(operation)
      return if operation.federation_enqueued_at && operation.federation_enqueued_at >= ENQUEUE_LEASE.ago

      # The replacement is committed. Ordering is enforced per shared inbox
      # by OrderedReboostDeliveryWorker, not by delaying both activities.
      raise EnqueueRejected unless Reboost::FederationWorker.perform_async(operation.id)

      operation.update!(federation_enqueued_at: Time.current)
    end
    Reboost::Log.emit('federation_scheduled', operation_id: operation.id, gap_seconds: 0)
  end
end
