# frozen_string_literal: true

class ActivityPub::ProcessCollectionService < BaseService
  include JsonLdHelper
  include DomainControlHelper

  # This is a review gate, not a production configuration switch. Leave it
  # disabled until replay, semantic ambiguity, and forwarding are reviewed.
  RELAYED_LD_DELIVERY_ENABLED = false
  RELAYED_LD_TYPES = %w(Create Announce).freeze

  def call(body, account, **options)
    @account = account
    @json    = Oj.load(body, mode: :strict)
    @options = options

    return unless @json.is_a?(Hash)
    return if !supported_context? || suspended_actor? || @account.local?
    return process_relayed_activity if @json.key?('actor') && !authenticated_actor?(@json)

    # Direct delivery remains HTTP-authenticated and does not interpret or
    # forward embedded signatures. Collection items cannot opt into LD auth.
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
    actor = reference_id(item['actor'])
    actor.is_a?(String) && actor.present? && actor == @account.uri
  end

  def process_relayed_activity
    return unless RELAYED_LD_DELIVERY_ENABLED
    return if @account.suspended? || domain_not_allowed?(@account.domain) || domain_not_allowed?(@account.uri)
    return unless @json['signature'].is_a?(Hash) && supported_relay_shape?(@json)

    candidate = ActivityPub::LdActivityCandidate.new.call(@json)
    return unless candidate && candidate.account.is_a?(Account)
    return if candidate.account.local? || candidate.account.suspended?
    return unless candidate.account.uri == reference_id(@json['actor'])
    return unless supported_relay_shape?(candidate.activity) && relay_identity(candidate.activity) == relay_identity(@json)
    return if candidate.activity.key?('signature')

    # Dispatch only the verified candidate. Never fall back to the original
    # JSON, and keep the HTTP sender distinct from the verified LD actor.
    @options = @options.merge(relayed_through_account: @account)
    @account = candidate.account
    @json = candidate.activity
    process_items [@json]
  end

  def supported_relay_shape?(item)
    return false unless item.is_a?(Hash) && RELAYED_LD_TYPES.include?(item['type'])

    actor = reference_id(item['actor'])
    origin = http_origin(actor)
    return false if origin.nil? || http_origin(item['id']) != origin || !public_relay_audience?(item)

    object = item['object']
    if item['type'] == 'Announce'
      object.is_a?(String) && !http_origin(object).nil?
    else
      object.is_a?(Hash) && object['type'] == 'Note' && reference_id(object['attributedTo']) == actor && http_origin(object['id']) == origin && public_relay_audience?(object)
    end
  end

  def relay_identity(item)
    [item['id'], item['type'], reference_id(item['actor']), reference_id(item['object'])]
  end

  def reference_id(value)
    value.is_a?(Hash) ? value['id'] : value
  end

  def public_relay_audience?(item)
    as_array(item['to']).any? { |recipient| ActivityPub::TagManager.instance.public_collection?(reference_id(recipient)) }
  end

  def http_origin(value)
    return unless value.is_a?(String) && RDF::URI(value).valid?

    uri = Addressable::URI.parse(value)
    return unless %w(http https).include?(uri.scheme) && uri.host.present? && uri.userinfo.blank?

    [uri.scheme, uri.normalized_host, uri.port || uri.default_port]
  rescue Addressable::URI::InvalidURIError
    nil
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
