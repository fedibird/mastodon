# frozen_string_literal: true

class ActivityPub::ProcessCollectionService < BaseService
  include JsonLdHelper

  def call(body, account, **options)
    @account = account
    @json    = Oj.load(body, mode: :strict)
    @options = options

    return unless @json.is_a?(Hash)
    return if !supported_context? || suspended_actor? || @account.local?
    return if @json.key?('actor') && !authenticated_actor?(@json)

    # Temporarily trust only the HTTP-authenticated sender. Do not interpret
    # or forward embedded signatures until inbound LD verification is hardened.
    case @json['type']
    when 'Collection', 'CollectionPage'
      process_items as_array(@json['items'].presence || @json['orderedItems'].presence || [])
    when 'OrderedCollection', 'OrderedCollectionPage'
      process_items as_array(@json['orderedItems'].presence || @json['items'].presence || [])
    else
      process_items [@json]
    end
  rescue Oj::ParseError
    nil
  end

  private

  def authenticated_actor?(item)
    actor = item['actor']
    actor = actor['id'] if actor.is_a?(Hash)
    actor.is_a?(String) && actor.present? && actor == @account.uri
  end

  def suspended_actor?
    @account.suspended? && !activity_allowed_while_suspended?
  end

  def activity_allowed_while_suspended?
    %w(Delete Reject Undo Update).include?(@json['type'])
  end

  def process_items(items)
    items.reverse_each.filter_map { |item| process_item(item) }
  end

  def supported_context?
    super(@json)
  end

  def process_item(item)
    return unless item.is_a?(Hash) && authenticated_actor?(item)

    activity = ActivityPub::Activity.factory(item.without('signature'), @account, **@options.merge(delivery: true))
    activity&.perform
  end
end
