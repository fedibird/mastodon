# frozen_string_literal: true

# Experimental admission boundary. Do not connect to the inbox until key
# ownership, replay, forwarding, and activity-specific authorization have
# been reviewed. This class never dispatches an activity.
class ActivityPub::LdActivityCandidate
  include JsonLdHelper

  Result = Struct.new(:account, :activity, keyword_init: true)
  ACTIVITY_TYPES = %w(Accept Add Announce Block Create Delete EmojiReact Flag Follow Like Move Reject Remove Undo Update).freeze

  def call(json)
    return unless json.is_a?(Hash) && json['signature'].is_a?(Hash)

    check_jsonld_limits!(json)
    return unless supported_context?(json)

    identity = activity_identity(json)
    return if identity.nil?
    return unless permitted_relay_activity?(json, identity.last)

    @contexts = {}
    original = json.deep_dup
    loader = method(:load_jsonld_context)
    canonicalizer = ActivityPub::StrictRdfCanonicalizer.new(document_loader: loader)
    document_hash = Digest::SHA256.hexdigest(canonicalizer.call(original.without('signature').deep_dup))

    normalized = compact(original)
    return unless normalized.is_a?(Hash)

    check_jsonld_limits!(normalized)
    return unless supported_context?(normalized) && activity_identity(normalized) == identity
    return unless permitted_relay_activity?(normalized, identity.last)

    account = ActivityPub::LinkedDataSignature.new(normalized, document_loader: loader).verify_account!(expected_document_hash: document_hash, expected_actor_uri: identity.last)
    return unless account.is_a?(Account) && !account.local? && account.uri == identity.last

    # The only returned payload is the exact compacted document that was
    # hashed and verified. Never restore the original fields or forward a
    # signature until a separate forwarding contract has been established.
    Result.new(account: account, activity: normalized.without('signature'))
  rescue InvalidLdDocument, JSON::LD::JsonLdError, RDF::WriterError, Addressable::URI::InvalidURIError, ArgumentError
    nil
  ensure
    @contexts = nil
  end

  private

  def activity_identity(json)
    actor = json['actor']
    actor = actor['id'] if actor.is_a?(Hash)
    id = json['id']
    type = json['type']
    return unless http_iri?(id) && http_iri?(actor) && ACTIVITY_TYPES.include?(type)

    [id, type, actor]
  end

  # Account state changes require a separate authorization path. In particular,
  # do not let a relayed Update supply a new key, even with a valid old key.
  def permitted_relay_activity?(json, actor_uri)
    case json['type']
    when 'Update'
      object = json['object']
      object.is_a?(Hash) && %w(Note Question).include?(object['type']) && http_iri?(object['id']) && object['id'] != actor_uri
    when 'Delete'
      object = json['object']
      object = object['id'] if object.is_a?(Hash)
      http_iri?(object) && object != actor_uri
    when 'Move'
      false
    else
      true
    end
  end

  def http_iri?(value)
    return false unless value.is_a?(String) && RDF::URI(value).valid?

    uri = Addressable::URI.parse(value)
    %w(http https).include?(uri.scheme) && uri.host.present?
  end

  # Use a per-admission snapshot for documents loaded through this callback.
  # Return fresh copies since json-ld can mutate the remote document object.
  def load_jsonld_context(url, options = {})
    cached = @contexts[url] ||= super(url, options, &nil)
    document = cached.dup
    document.document = cached.document.deep_dup
    block_given? ? yield(document) : document
  end
end
