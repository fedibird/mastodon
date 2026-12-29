# frozen_string_literal: true

class ActivityPub::LinkedDataSignature
  include JsonLdHelper
  include DomainControlHelper

  CONTEXT = 'https://w3id.org/identity/v1'
  SIGNATURE_CONTEXT = 'https://w3id.org/security/v1'
  RELAY_SIGNATURE_MAX_AGE = 48 * 60 * 60
  RELAY_SIGNATURE_CLOCK_SKEW = 5 * 60

  def initialize(json, document_loader: nil)
    @json = json.with_indifferent_access
    @document_loader = document_loader || method(:load_jsonld_context)
  end

  def verify_account!(expected_document_hash: nil, expected_actor_uri: nil)
    return unless @json['signature'].is_a?(Hash)

    check_jsonld_limits!(@json)
    return if ambiguous_jsonld_structure?(@json)

    raw_options = @json['signature']
    return if raw_options.key?('@context')

    # Use the same interpretation of signature options for verification and
    # authorization. The identity context is fixed, as it is when signing.
    signature_options = JSON::LD::API.compact(raw_options.merge('@context' => CONTEXT), CONTEXT, documentLoader: @document_loader)
    return unless signature_options.is_a?(Hash)

    check_jsonld_limits!(signature_options)
    return if ambiguous_jsonld_structure?(signature_options)

    type        = signature_options['type']
    creator_uri = signature_options['creator']
    signature   = signature_options['signatureValue']

    return unless type == 'RsaSignature2017'
    return unless creator_uri.is_a?(String) && !unsupported_uri_scheme?(creator_uri)
    return unless signature.is_a?(String) && signature.present?
    return if raw_options.key?('expires') && !signature_options.key?('expires')
    return unless valid_expiration?(signature_options)
    return if expected_actor_uri && !valid_relay_creation_time?(signature_options)

    signature_bytes = Base64.strict_decode64(signature)

    # Reject documents that cannot be represented safely in RDF before
    # attempting remote key discovery. Both signing and verification use
    # safe RDF conversion; inbound verification adds stricter resource limits.
    canonicalizer = ActivityPub::StrictRdfCanonicalizer.new(document_loader: @document_loader)
    options_hash = strict_hash(canonicalizer, signature_options.without('type', 'id', 'signatureValue'))
    document_hash = strict_hash(canonicalizer, @json.without('signature'))
    return if expected_document_hash && document_hash != expected_document_hash

    to_be_verified = options_hash + document_hash

    creator = if expected_actor_uri.nil?
                legacy_creator(creator_uri)
              else
                known_creator(creator_uri, expected_actor_uri)
              end
    return if creator.nil? || creator.public_key.blank?

    public_key = OpenSSL::PKey::RSA.new(creator.public_key)
    creator if public_key.verify(OpenSSL::Digest.new('SHA256'), signature_bytes, to_be_verified)
  rescue JsonLdHelper::InvalidLdDocument, JSON::LD::JsonLdError, RDF::WriterError, OpenSSL::PKey::PKeyError, Addressable::URI::InvalidURIError, ArgumentError
    nil
  end

  def sign!(creator, sign_with: nil)
    options = {
      'type'    => 'RsaSignature2017',
      'creator' => [ActivityPub::TagManager.instance.uri_for(creator), '#main-key'].join,
      'created' => Time.now.utc.iso8601,
    }

    options_hash  = hash(options.without('type', 'id', 'signatureValue').merge('@context' => CONTEXT))
    document_hash = hash(@json.without('signature'))
    to_be_signed  = options_hash + document_hash
    keypair       = sign_with.present? ? OpenSSL::PKey::RSA.new(sign_with) : creator.keypair

    signature = Base64.strict_encode64(keypair.sign(OpenSSL::Digest.new('SHA256'), to_be_signed))

    # Mastodon's context is either an array or a single URL
    context_with_security = Array(@json['@context'])
    context_with_security << 'https://w3id.org/security/v1'
    context_with_security.uniq!
    context_with_security = context_with_security.first if context_with_security.size == 1

    @json.merge('signature' => options.merge('signatureValue' => signature), '@context' => context_with_security)
  end

  private

  # Compatibility for standalone verification; never use this discovery path
  # to authorize a relayed activity. The inbox candidate always supplies an actor.
  def legacy_creator(creator_uri)
    creator = ActivityPub::TagManager.instance.uri_to_resource(creator_uri, Account)
    creator&.public_key.present? ? creator : ActivityPub::FetchRemoteKeyService.new.call(creator_uri)
  end

  # Fedibird stores a single public key per account, not the advertised key ID.
  # Restrict admission to an exact, already-known actor and its stored PEM.
  # Do not discover or refresh a key on the strength of an unverified delivery.
  def known_creator(creator_uri, actor_uri)
    return unless actor_uri.is_a?(String) && RDF::URI(actor_uri).valid? && RDF::URI(creator_uri).valid?
    return unless actor_key_reference?(creator_uri, actor_uri)
    return if ActivityPub::TagManager.instance.local_uri?(actor_uri) || domain_not_allowed?(actor_uri)

    accounts = Account.remote.where(uri: actor_uri, protocol: :activitypub).limit(2).to_a
    return unless accounts.one?

    account = accounts.first
    return if account.uri != actor_uri || domain_not_allowed?(account.domain)

    account
  end

  def actor_key_reference?(creator_uri, actor_uri)
    return true if creator_uri == actor_uri
    return false if actor_uri.include?('#')

    resource, fragment = creator_uri.split('#', 2)
    resource == actor_uri && fragment.present?
  end

  # Older signatures may not have an explicit expiration. In the relay
  # admission path, require a signed creation time and bound its age anyway.
  def valid_relay_creation_time?(options)
    created = options['created']
    return false unless created.is_a?(String) && /(?:Z|[+-]\d{2}:\d{2})\z/.match?(created)

    now = Time.now.utc
    timestamp = Time.iso8601(created)
    timestamp > now - RELAY_SIGNATURE_MAX_AGE && timestamp <= now + RELAY_SIGNATURE_CLOCK_SKEW
  rescue ArgumentError
    false
  end

  def valid_expiration?(options)
    return true unless options.key?('expires')

    expires = options['expires']
    expires.is_a?(String) && Time.iso8601(expires) > Time.now.utc
  rescue ArgumentError
    false
  end

  def strict_hash(canonicalizer, obj)
    Digest::SHA256.hexdigest(canonicalizer.call(obj))
  end

  def hash(obj)
    Digest::SHA256.hexdigest(canonicalize(obj))
  end
end
