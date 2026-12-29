# frozen_string_literal: true

class ActivityPub::Dereferencer
  include JsonLdHelper

  def initialize(uri, permitted_origin: nil, signature_account: nil)
    @uri               = uri
    @permitted_origin  = permitted_origin
    @signature_account = signature_account
  end

  def object
    @object ||= fetch_object!
  end

  private

  def bear_cap?
    @uri.start_with?('bear:')
  end

  def fetch_object!
    if bear_cap?
      fetch_with_token!
    else
      fetch_with_signature!
    end
  end

  def fetch_with_token!
    perform_request(bear_cap['u'], headers: { 'Authorization' => "Bearer #{bear_cap['t']}" })
  end

  def fetch_with_signature!
    perform_request(@uri)
  end

  def bear_cap
    @bear_cap ||= Addressable::URI.parse(@uri).query_values
  end

  def perform_request(uri, headers: nil)
    return if non_matching_uri_hosts?(@permitted_origin, uri)

    req = Request.new(:get, uri, follow: false)

    req.add_headers('Accept' => 'application/activity+json, application/ld+json')
    req.add_headers(headers) if headers
    req.on_behalf_of(@signature_account) if @signature_account

    req.perform do |res|
      # A redirect cannot authenticate the requested object. Do not retry it.
      next if (300...400).cover?(res.code)

      if res.code == 200
        # The response URI is the one the client sent. Do not treat that
        # transport normalization as a match for the ActivityPub identifier.
        next unless res.uri.to_s == req.normalized_uri

        json = body_to_json(res.body_with_limit)
        json if json.is_a?(Hash) && json['id'] == uri
      else
        raise Mastodon::UnexpectedResponseError, res unless response_successful?(res) || response_error_unsalvageable?(res)
      end
    end
  end
end
