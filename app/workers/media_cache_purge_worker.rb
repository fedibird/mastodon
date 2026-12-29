# frozen_string_literal: true

class MediaCachePurgeWorker
  include Sidekiq::Worker

  sidekiq_options queue: 'pull', retry: 12

  def perform(id)
    return unless CacheBuster.media_enabled? && CacheBuster.media_endpoint

    raise ArgumentError, 'Invalid attachment ID' unless /\A[1-9][0-9]{0,18}\z/.match?(id) && id.to_i <= 2**63 - 1
    return if MediaAttachment.unscoped.exists?(id)

    endpoint = Addressable::URI.parse(CacheBuster.media_endpoint)
    raise ArgumentError, 'Expected a fixed HTTPS purge endpoint' unless endpoint.scheme == 'https' && endpoint.host.present? && !endpoint.userinfo && !endpoint.query && !endpoint.fragment

    key = File.read(ENV.fetch('CACHE_BUSTER_MEDIA_KEY_FILE')).strip
    raise ArgumentError, 'Invalid purge key' unless /\A[a-f0-9]{64}\z/.match?(key)

    payload = "purge-v1:#{Time.now.to_i}:#{id}:all"
    mac = OpenSSL::HMAC.hexdigest('SHA256', key, payload)
    request = Request.new(:post, endpoint.to_s, body: "#{payload}:#{mac}", follow: false)
    request.add_headers('Content-Type' => 'text/plain')
    request.perform { |response| raise Mastodon::UnexpectedResponseError, response unless response.code == 204 }
  end
end
