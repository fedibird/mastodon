# frozen_string_literal: true

class ActivityPub::FetchRemoteAccountService < BaseService
  include JsonLdHelper
  include DomainControlHelper
  include WebfingerHelper

  class Error < StandardError; end

  attr_reader :deferred_group_affiliations_collection, :deferred_group_affiliations_invalid

  SUPPORTED_TYPES = %w(Application Group Organization Person Service).freeze

  # Does a WebFinger roundtrip on each call, unless `only_key` is true
  # `id` is retained from the historical signature. This fetch always requests
  # the actor document by URI; `only_key` is the switch that skips permissions.
  def call(uri, id: true, prefetched_body: nil, break_on_redirect: false, only_key: false, suppress_errors: true, defer_group_affiliations: false, revalidation_fence: nil, raise_on_temporary_error: false) # rubocop:disable Metrics/ParameterLists, Lint/UnusedMethodArgument
    return if domain_not_allowed?(uri)
    return ActivityPub::TagManager.instance.uri_to_resource(uri, Account) if ActivityPub::TagManager.instance.local_uri?(uri)

    @json = begin
      if prefetched_body.nil?
        on_status = FetchResourceService.method(:check_temporary_failure!) if raise_on_temporary_error
        fetch_resource(uri, true, &on_status)
      else
        body_to_json(prefetched_body, compare_id: uri)
      end
    rescue Oj::ParseError
      raise Error, "Error parsing JSON-LD document #{uri}"
    end

    raise Error, "Error fetching actor JSON at #{uri}" if @json.nil?
    raise Error, "Unsupported JSON-LD context for document #{uri}" unless supported_context?
    raise Error, "Unexpected object type for actor #{uri} (expected any of: #{SUPPORTED_TYPES})" unless expected_type?
    raise Error, "Actor #{uri} has moved to #{@json['movedTo']}" if break_on_redirect && @json['movedTo'].present?

    @uri      = @json['id']
    @username = @json['preferredUsername']
    @domain   = Addressable::URI.parse(@uri).normalized_host

    check_webfinger!(raise_on_temporary_error) unless only_key

    processor = ActivityPub::ProcessAccountService.new
    process = lambda do
      processor.call(@username, @domain, @json, only_key: only_key, verified_webfinger: !only_key, defer_group_affiliations: defer_group_affiliations)
    end
    # The fence covers only the post-fetch write. HTTP and WebFinger stay outside it.
    account = revalidation_fence ? revalidation_fence.call(&process) : process.call
    @deferred_group_affiliations_collection = processor.deferred_group_affiliations_collection
    @deferred_group_affiliations_invalid = processor.deferred_group_affiliations_invalid
    account
  rescue Error => e
    Rails.logger.debug "Fetching account #{uri} failed: #{e.message}"
    raise unless suppress_errors
  end

  private

  def check_webfinger!(raise_on_temporary_error)
    webfinger                            = webfinger!("acct:#{@username}@#{@domain}")
    confirmed_username, confirmed_domain = split_acct(webfinger.subject)

    if @username.casecmp(confirmed_username).zero? && @domain.casecmp(confirmed_domain).zero?
      raise Error, "Webfinger response for #{@username}@#{@domain} does not loop back to #{@uri}" if webfinger.link('self', 'href') != @uri
      return
    end

    webfinger                            = webfinger!("acct:#{confirmed_username}@#{confirmed_domain}")
    @username, @domain                   = split_acct(webfinger.subject)

    unless confirmed_username.casecmp(@username).zero? && confirmed_domain.casecmp(@domain).zero?
      raise Webfinger::RedirectError, "Too many webfinger redirects for URI #{uri} (stopped at #{@username}@#{@domain})"
    end

    raise Error, "Webfinger response for #{@username}@#{@domain} does not loop back to #{@uri}" if webfinger.link('self', 'href') != @uri
  rescue Webfinger::RedirectError => e
    raise Error, e.message
  rescue Webfinger::Error => e
    FetchResourceService.check_temporary_failure!(e.code) if raise_on_temporary_error && e.is_a?(Webfinger::ResponseError)

    raise Error, "Webfinger error when resolving #{@username}@#{@domain}: #{e.message}"
  end

  def split_acct(acct)
    acct&.gsub(/\Aacct:/, '')&.split('@')
  end

  def supported_context?
    super(@json)
  end

  def expected_type?
    equals_or_includes_any?(@json['type'], SUPPORTED_TYPES)
  end
end
