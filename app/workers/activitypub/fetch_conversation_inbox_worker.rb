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

  def perform(status_id, conversation_id)
    status = Status.find_by(id: status_id, conversation_id: conversation_id)
    return unless status&.public_visibility? && !status.local? && !status.account.suspended?

    conversation = status.conversation
    return if conversation.nil? || conversation.local? || conversation.inbox_url.present?

    uri = conversation.uri
    return unless self.class.same_https_origin?(uri, status.account.uri)

    # fetch_resource checks the response ID and disallows redirects.
    inbox = fetch_resource(uri, true)&.fetch('inbox', nil)
    return unless self.class.same_https_origin?(inbox, uri)

    conversation.with_lock do
      conversation.update!(inbox_url: inbox) if conversation.uri == uri && conversation.inbox_url.blank?
    end
  end
end
