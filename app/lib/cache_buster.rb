# frozen_string_literal: true

class CacheBuster
  METHODS = { 'GET' => :get, 'POST' => :post, 'PURGE' => :purge, 'DELETE' => :delete }.freeze

  def self.media_enabled?
    Rails.configuration.x.cache_buster_enabled && ENV['CACHE_BUSTER_MEDIA_ENABLED'] == 'true'
  end

  def self.media_endpoint
    ENV['CACHE_BUSTER_MEDIA_ENDPOINT'].presence
  end

  def initialize(options = {})
    @secret_header = options[:secret_header]
    @secret = options[:secret]
    @http_method = METHODS.fetch((options[:http_method].presence || ENV['CACHE_BUSTER_HTTP_METHOD'].presence || 'GET').upcase)
  end

  def bust(url)
    site = Addressable::URI.parse(url).normalized_site

    RequestPool.current.with(site) do |client|
      request = Request.new(@http_method, url, http_client: client, follow: false)
      request.add_headers(@secret_header => @secret) if @secret_header.present? && @secret.present?
      request.perform do |response|
        raise Mastodon::UnexpectedResponseError, response unless response.code.between?(200, 299) || [404, 410].include?(response.code)
      end
    end
  end
end
