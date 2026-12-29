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

  def perform(status_id, conversation_id)
    conversation = Conversation.find_by(id: conversation_id)
    return unless conversation && !conversation.local? && conversation.inbox_url == ''

    uri = conversation.uri
    status = Status.find_by(id: status_id, conversation_id: conversation_id)
    return unless eligible?(status, uri) || another_public_post?(conversation_id, uri)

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

  def another_public_post?(conversation_id, uri)
    # A later reply may have shared the deleted post's lease. Bound the
    # fallback scan and recheck origin and eligibility before any request.
    Status.remote.public_visibility.where(conversation_id: conversation_id).recent.limit(16).preload(:account)
          .any? { |candidate| eligible?(candidate, uri) }
  end
end
