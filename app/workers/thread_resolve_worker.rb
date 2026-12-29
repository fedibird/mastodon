# frozen_string_literal: true

class ThreadResolveWorker
  include Sidekiq::Worker
  include ExponentialBackoff

  sidekiq_options queue: 'pull', retry: 3

  def perform(child_status_id, parent_url)
    child_status = Status.find(child_status_id)
    return if child_status.in_reply_to_id.present?

    parent_status = FetchRemoteStatusService.new.call(parent_url, raise_on_temporary_error: true)

    return if parent_status.nil? || parent_status.id == child_status.id

    # A retry or concurrent delivery may already have repaired the thread.
    child_status.with_lock do
      next if child_status.in_reply_to_id.present?

      child_status.thread = parent_status
      child_status.save!
    end
  rescue HTTP::TimeoutError, HTTP::ConnectionError => e
    raise FetchResourceService::TemporaryError, e.class.name, cause: nil
  rescue ActiveRecord::RecordNotFound
    true
  end
end
