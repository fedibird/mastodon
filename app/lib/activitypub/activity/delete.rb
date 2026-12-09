# frozen_string_literal: true

class ActivityPub::Activity::Delete < ActivityPub::Activity
  def perform
    if @account.uri == object_uri
      delete_person
    elsif @json['expiry'].present? || @json['_:expiry'].present?
      expire_note
    else
      delete_note
    end
  end

  private

  def delete_person
    with_redis_lock("delete_in_progress:#{@account.id}", autorelease: 2.hours.seconds, raise_on_failure: false) do
      DeleteAccountService.new.call(@account, reserve_username: false, skip_activitypub: true)
    end
  end

  def delete_note
    return if object_uri.nil?

    with_redis_lock("delete_status_in_progress:#{object_uri}", raise_on_failure: false) do
      unless non_matching_uri_hosts?(@account.uri, object_uri)
        # This lock ensures a concurrent `ActivityPub::Activity::Create` either
        # does not create a status at all, or has finished saving it to the
        # database before we try to load it.
        # Without the lock, `delete_later!` could be called after `delete_arrived_first?`
        # and `Status.find` before `Status.create!`
        with_redis_lock("create:#{object_uri}") { delete_later!(object_uri) }

        Tombstone.find_or_create_by(uri: object_uri, account: @account)
      end

      @status   = Status.include_expired.find_by(uri: object_uri, account: @account)
      @status ||= Status.include_expired.find_by(uri: @object['atomUri'], account: @account) if @object.is_a?(Hash) && @object['atomUri'].present?

      return if @status.nil?

      forward! if @json['signature'].present? && @status.distributable?
      delete_now!
    end
  end

  def expire_note
    return if object_uri.nil?

    with_redis_lock("delete_status_in_progress:#{object_uri}", autorelease: 5.minutes.seconds) do
      # Serialize the lookup and expiration with Create, in either arrival order.
      with_redis_lock("create:#{object_uri}") do
        @status   = Status.include_expired.find_by(uri: object_uri, account: @account)
        @status ||= Status.include_expired.find_by(uri: @object['atomUri'], account: @account) if @object.is_a?(Hash) && @object['atomUri'].present?

        if @status.nil?
          record_expiry_before_create!
          return
        end
        return if @status.expired?

        forward! if @json['signature'].present? && @status.distributable?
        expire_now!
      end
    end
  end

  def record_expiry_before_create!
    # An unknown object must be on the authenticated actor's host. The
    # marker is actor-scoped, unlike a normal URI-wide deletion tombstone.
    return if unsupported_uri_scheme?(object_uri)

    uri = Addressable::URI.parse(object_uri)
    actor_host = Addressable::URI.parse(@account.uri).host
    return if actor_host.blank? || uri.host.blank? || uri.userinfo.present? || !actor_host.casecmp?(uri.host)

    RemoteStatusExpiryMarker.record!(@account, object_uri)
  rescue Addressable::URI::InvalidURIError
    nil
  end

  def rebloggers_ids
    return @rebloggers_ids if defined?(@rebloggers_ids)
    @rebloggers_ids = @status.reblogs.includes(:account).references(:account).merge(Account.local).pluck(:account_id)
  end

  def inboxes_for_reblogs
    Account.where(id: ::Follow.where(target_account_id: rebloggers_ids, delivery: true).select(:account_id)).inboxes
  end

  def replied_to_status
    return @replied_to_status if defined?(@replied_to_status)
    @replied_to_status = @status.thread
  end

  def reply_to_local?
    !replied_to_status.nil? && replied_to_status.account.local?
  end

  def inboxes_for_reply
    replied_to_status.account.delivery_followers.inboxes
  end

  def forward!
    inboxes = inboxes_for_reblogs
    inboxes += inboxes_for_reply if reply_to_local?
    inboxes -= [@account.preferred_inbox_url]

    sender_id = reply_to_local? ? replied_to_status.account_id : rebloggers_ids.first

    ActivityPub::LowPriorityDeliveryWorker.push_bulk(inboxes.uniq) do |inbox_url|
      [payload, sender_id, inbox_url]
    end
  end

  def delete_now!
    RemoveStatusService.new.call(@status, redraft: false)
  end

  def expire_now!
    RemoveStatusService.new.call(@status, redraft: false, mark_expired: true)
  end

  def payload
    @payload ||= Oj.dump(@json)
  end
end
