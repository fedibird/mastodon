# frozen_string_literal: true

class ActivityPub::ProcessCollectionService < BaseService
  include JsonLdHelper
  include DomainControlHelper

  # This is a review gate, not a production configuration switch. Leave it
  # disabled until replay, semantic ambiguity, and forwarding are reviewed.
  RELAYED_LD_DELIVERY_ENABLED = false
  # Undo of a known boost does not leave a durable cancellation record.
  # Do not authorize relayed Announce until cancellation/reboost is resolved.
  RELAYED_LD_TYPES = %w(Create).freeze
  RELAYED_LD_CONTEXT = %w(https://www.w3.org/ns/activitystreams https://w3id.org/security/v1).freeze
  RELAYED_PUBLIC_IRI = 'https://www.w3.org/ns/activitystreams#Public'
  RELAYED_ACTIVITY_FIELDS = %w(@context signature id type actor to cc published object).freeze
  RELAYED_NOTE_FIELDS = %w(id type attributedTo to cc published content summary sensitive url).freeze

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
    return unless @json['signature'].is_a?(Hash) && @json['@context'] == RELAYED_LD_CONTEXT

    original_projection = relay_projection(@json)
    return if original_projection.nil?

    candidate = ActivityPub::LdActivityCandidate.new.call(@json)
    return unless candidate && candidate.account.is_a?(Account)
    return if candidate.account.local? || candidate.account.suspended?
    return unless candidate.account.uri == reference_id(@json['actor'])
    return unless candidate.activity.is_a?(Hash) && !candidate.activity.key?('signature')
    return unless relay_projection(candidate.activity, compacted: true) == original_projection

    # Dispatch only the verified candidate. Never fall back to the original
    # JSON, and keep the HTTP sender distinct from the verified LD actor.
    @options = @options.merge(relayed_through_account: @account)
    @account = candidate.account
    @json = candidate.activity
    process_items [@json]
  end

  # For the initial relay admission profile, accept only a deliberately
  # small Note vocabulary with unambiguous scalar values. RDF equivalence
  # does not imply equivalence for arbitrary JSON consumed by Activity.
  # Compare projections for admission only; dispatch the verified payload.
  def relay_projection(item, compacted: false)
    return unless item.is_a?(Hash) && (item.keys - RELAYED_ACTIVITY_FIELDS).empty? && RELAYED_LD_TYPES.include?(item['type'])

    actor = item['actor']
    origin = http_origin(actor)
    return if origin.nil? || http_origin(item['id']) != origin
    return if item.key?('published') && !relay_timestamp?(item['published'])

    audience = relay_audience(item, compacted: compacted)
    note = relay_note_projection(item['object'], actor, origin, compacted: compacted)
    return if audience.nil? || note.nil?

    item.slice('id', 'type', 'actor', 'published').merge(audience).merge('object' => note)
  end

  def relay_note_projection(object, actor, origin, compacted:)
    return unless object.is_a?(Hash) && (object.keys - RELAYED_NOTE_FIELDS).empty?
    return unless object['type'] == 'Note' && object['attributedTo'] == actor && http_origin(object['id']) == origin
    return unless object['content'].is_a?(String) && object['content'].present?
    return if object.key?('summary') && !object['summary'].is_a?(String)
    return if object.key?('sensitive') && ![true, false].include?(object['sensitive'])
    return if object.key?('published') && !relay_timestamp?(object['published'])
    return if object.key?('url') && http_origin(object['url']).nil?

    audience = relay_audience(object, compacted: compacted)
    return if audience.nil?

    object.except('to', 'cc').merge(audience)
  end

  def relay_timestamp?(value)
    return false unless value.is_a?(String) && /(?:Z|[+-]\d{2}:\d{2})\z/.match?(value)

    Time.iso8601(value)
    true
  rescue ArgumentError
    false
  end

  # A singleton array and its scalar representation are the only shape
  # changes accepted here. Do not accept multiple recipients or objects.
  def relay_audience(item, compacted:)
    to = as_array(item['to'])
    return unless to.size == 1 && (to.first == RELAYED_PUBLIC_IRI || (compacted && to.first == 'as:Public'))

    audience = { 'to' => RELAYED_PUBLIC_IRI }
    if item.key?('cc')
      cc = as_array(item['cc'])
      return unless cc.size == 1 && http_origin(cc.first)

      audience['cc'] = cc.first
    end
    audience
  end

  def reference_id(value)
    value.is_a?(Hash) ? value['id'] : value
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
