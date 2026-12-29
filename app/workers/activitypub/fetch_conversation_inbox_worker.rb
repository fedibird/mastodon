# frozen_string_literal: true

class ActivityPub::FetchConversationInboxWorker
  include Sidekiq::Worker
  include JsonLdHelper

  sidekiq_options queue: 'pull', retry: 3

  def self.same_https_origin?(url, reference)
    return false unless url.is_a?(String) && reference.is_a?(String)

    parsed = Addressable::URI.parse(url)
    parsed.scheme == 'https' && parsed.host.present? && parsed.userinfo.nil? &&
      parsed.fragment.nil? && parsed.origin == Addressable::URI.parse(reference).origin
  rescue Addressable::URI::InvalidURIError
    false
  end

  def self.fill_inbox(conversation, uri, document)
    return unless document.is_a?(Hash) && document['id'] == uri

    inbox = document['inbox']
    return unless inbox.nil? || same_https_origin?(inbox, uri)

    conversation.with_lock do
      conversation.update!(inbox_url: inbox) if conversation.uri == uri && conversation.inbox_url == ''
    end
  end

  def self.schedule(status_id, conversation_id)
    # Share the lease between inbound posts and waiting outbound replies.
    key = "activitypub:context-recovery:#{conversation_id}"
    token = SecureRandom.hex(16)
    return unless RedisConfiguration.with { |client| client.set(key, token, nx: true, ex: 300) }

    begin
      queued = perform_in(1.minute, status_id, conversation_id)
      raise 'Conversation recovery not queued' unless queued
    rescue StandardError
      RedisConfiguration.with do |client|
        client.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end", keys: [key], argv: [token])
      end
      raise
    end
  end

  def perform(status_id, conversation_id, before_id = nil)
    conversation = Conversation.find_by(id: conversation_id)
    return unless conversation && !conversation.local? && conversation.inbox_url == ''

    uri = conversation.uri
    status = Status.find_by(id: status_id, conversation_id: conversation_id)
    return unless eligible?(status, uri) || another_public_post?(conversation_id, uri, before_id)

    # Keep redirects disabled and compare the document ID in fill_inbox.
    # Propagate temporary responses (including 429 and 503) to Sidekiq.
    document = fetch_resource_without_id_validation(uri, nil, true, request_options: { follow: false })
    self.class.fill_inbox(conversation, uri, document)
  end

  private

  def eligible?(status, uri)
    status&.public_visibility? && !status.local? && !status.account.suspended? &&
      self.class.same_https_origin?(uri, status.account.uri)
  end

  def another_public_post?(conversation_id, uri, before_id)
    # A later reply may have shared a deleted post's lease. Page by ID so
    # an unrelated origin cannot crowd out an older eligible public reply.
    scope = Status.remote.public_visibility.where(conversation_id: conversation_id)
    scope = scope.where(id: ...before_id) if before_id
    candidates = scope.recent.limit(17).preload(:account).to_a
    return true if candidates.first(16).any? { |candidate| eligible?(candidate, uri) }

    self.class.perform_in(5.seconds, nil, conversation_id, candidates[15].id) if candidates.size > 16
    false
  end
end
