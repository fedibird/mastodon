
# frozen_string_literal: true

class ActivityPub::Activity::Undo < ActivityPub::Activity
  def perform
    case @object['type']
    when 'Announce'
      undo_announce
    when 'Accept'
      undo_accept
    when 'Follow'
      undo_follow
    when 'Like'
      undo_like
    when 'Block'
      undo_block
    when 'EmojiReact'
      undo_like
    when nil
      handle_reference
    end
  end

  private

  def handle_reference
    # Some implementations do not inline the object, and as we don't have a
    # global index, we have to guess what object it is.
    return unless object_uri.is_a?(String) && object_uri.present?

    with_redis_lock(Reboost::AnnounceLock.activity_key(@account.id, object_uri)) do
      next if try_undo_announce || try_undo_accept || try_undo_follow || try_undo_like || try_undo_react || try_undo_block

      # The referenced activity may not arrive until after the Redis TTL.
      undo_known_announce(object_uri)
    end
  end

  def try_undo_announce
    return false if object_uri.blank?

    known = Status.include_expired.with_discarded.where.not(reblog_of_id: nil).exists?(uri: object_uri, account_id: @account.id)
    known ||= RemoteReboostHold.exists?(account_id: @account.id, activity_uri: object_uri)
    # An unknown reference leaves a tombstone even for a Follow or Block.
    # It prevents an Announce replay, but does not identify the activity type.
    known ||= ReboostAnnounceState.where.not(reblog_of_id: nil).exists?(account_id: @account.id, uri: object_uri)
    return false unless known

    undo_known_announce(object_uri)
    true
  end

  def try_undo_accept
    # We can't currently handle `Undo Accept` as we don't record `Accept`'s uri
    false
  end

  def try_undo_follow
    follow = @account.follow_requests.find_by(uri: object_uri) || @account.active_relationships.find_by(uri: object_uri)

    if follow.present?
      follow.destroy
      true
    else
      false
    end
  end

  def try_undo_like
    # There is an index on accounts, but an account may have *many* favs, so this may be too costly
    false
  end

  def try_undo_react
    emoji_reactions = @account.emoji_reactions.find_by(uri: object_uri)
    
    if emoji_reactions.present?
      emoji_reactions.destroy
      true
    else
      false
    end
  end

  def try_undo_block
    block = @account.block_relationships.find_by(uri: object_uri)

    if block.present?
      UnblockService.new.call(@account, block.target_account)
      true
    else
      false
    end
  end

  def undo_announce
    return unless object_uri.is_a?(String) && object_uri.present?
    return if @object.key?('object') && !valid_announce_target?

    with_redis_lock(Reboost::AnnounceLock.activity_key(@account.id, object_uri)) do
      next if try_undo_announce

      undo_known_announce(object_uri)
      # Only legacy, untracked wrappers may be addressed by an Atom alias.
      atom_uri = @object['atomUri']
      next unless atom_uri.is_a?(String) && atom_uri.present? && atom_uri != object_uri
      next if ReboostAnnounceState.exists?(account_id: @account.id, uri: atom_uri)

      legacy = Status.include_expired.where.not(reblog_of_id: nil).find_by(account: @account, uri: atom_uri)
      undo_known_announce(atom_uri) if legacy
    end
  end

  def valid_announce_target?
    ref = @object['object']
    ref = ref['id'] if ref.is_a?(Hash)
    ref.is_a?(String) && ref.present?
  end

  # An Undo names one Announce id. It removes that wrapper when it is still
  # the active boost, and it never removes a newer replacement of the same
  # original. The id stays superseded so a later redelivery cannot revive it.
  def undo_known_announce(uri)
    return false if uri.blank?

    wrappers = Status.include_expired.with_discarded.where(account: @account, uri: uri).where.not(reblog_of_id: nil)
    status = wrappers.first
    hold = RemoteReboostHold.find_by(account_id: @account.id, activity_uri: uri)
    original_id = status&.reblog_of_id || hold&.reblog_of_id || ReboostAnnounceState.where(account_id: @account.id, uri: uri).pick(:reblog_of_id)
    if original_id.nil?
      ReboostAnnounceState.supersede!(@account.id, uri)
      delete_later!(uri)
      return false
    end

    if @object.is_a?(Hash) && @object.key?('object')
      return false unless valid_announce_target?

      target = status_from_uri(target_uri)
      return false unless target && (target.reblog_of_id || target.id) == original_id
    end

    with_redis_lock(Reboost::AnnounceLock.key(@account.id, original_id)) do
      ReboostAnnounceState.supersede!(@account.id, uri, reblog_of_id: original_id)
      pending = RemoteReboostHold.find_by(account_id: @account.id, reblog_of_id: original_id, activity_uri: uri)
      ActivityPub::Activity::Announce.finish_replaced_status!(pending) if pending
      pending&.destroy!
      delete_later!(uri)

      # Discard happens before the distribution lock. A retry has to finish
      # the exact same wrapper, even if a new one has become visible.
      current = wrappers.find_by(reblog_of_id: original_id)
      next unless current

      retained = current.reported?
      RemoveStatusService.new.call(current, skip_remote: true, preserve: retained)
      Reboost::RetainedCount.release!(current.reblog, current) if retained
    end
    true
  end

  def undo_accept
    ::Follow.find_by(target_account: @account, uri: target_uri)&.revoke_request!
  end

  def undo_follow
    target_account = account_from_uri(target_uri)

    return if target_account.nil? || !target_account.local?

    if @account.following?(target_account)
      @account.unfollow!(target_account)
    elsif @account.requested?(target_account)
      FollowRequest.find_by(account: @account, target_account: target_account)&.destroy
    else
      delete_later!(object_uri)
    end
  end

  def undo_like
    @original_status = status_from_uri(target_uri)

    return if @original_status.nil?

    if shortcode.present?
      emoji_tag = @object['tag'].is_a?(Array) ? @object['tag']&.first : @object['tag']

      if emoji_tag.present? && emoji_tag['id'].present?
        uri    = emoji_tag['id']
        domain = Addressable::URI.parse(uri).normalized_host
        domain = nil if domain == Rails.configuration.x.local_domain
        emoji  = CustomEmoji.find_by(shortcode: shortcode, domain: domain)
      end

      if @account.reacted?(@original_status, shortcode, emoji)
        @original_status.emoji_reactions.where(account: @account, name: shortcode, custom_emoji: emoji).first&.destroy
  
        if @original_status.account.local?
          forward_for_undo_emoji_reaction
          relay_for_undo_emoji_reaction
        end
      else
        delete_later!(object_uri)
      end
    else
      if @account.favourited?(@original_status)
        @original_status.favourites.where(account: @account).first&.destroy
      else
        delete_later!(object_uri)
      end
    end
  end

  def forward_for_undo_emoji_reaction
    return unless @json['signature'].present?

    ActivityPub::RawDistributionWorker.perform_async(Oj.dump(@json), @original_status.account.id, [@account.preferred_inbox_url])
  end

  def relay_for_undo_emoji_reaction
    return unless @json['signature'].present? && @original_status.public_visibility?

    ActivityPub::DeliveryWorker.push_bulk(Relay.enabled.pluck(:inbox_url)) do |inbox_url|
      [Oj.dump(@json), @original_status.account.id, inbox_url]
    end
  end

  def shortcode
    return @shortcode if defined?(@shortcode)

    @shortcode = begin
      if @object['_misskey_reaction'] == '⭐'
        nil
      else
        @object['content']&.delete(':')
      end
    end
  end

  def undo_block
    target_account = account_from_uri(target_uri)

    return if target_account.nil? || !target_account.local?

    if @account.blocking?(target_account)
      UnblockService.new.call(@account, target_account)
    else
      delete_later!(object_uri)
    end
  end

  def target_uri
    @target_uri ||= value_or_id(@object['object'])
  end
end
