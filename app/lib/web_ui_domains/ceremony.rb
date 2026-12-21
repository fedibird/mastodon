# frozen_string_literal: true

module WebUiDomains
  # Strict entrances share the existing RP ID, but never a list of origins.
  # The cookie holds a generation identifier, not the challenge itself.
  class Ceremony
    include Redisable

    TTL = 120
    CONSUME = <<~LUA
      local current = redis.call('GET', KEYS[1])
      if not current or string.sub(current, 1, #ARGV[1]) ~= ARGV[1] then return nil end
      redis.call('DEL', KEYS[1])
      return string.sub(current, #ARGV[1] + 1)
    LUA

    def initialize(origin, purpose, user_id, scope, session)
      @origin = origin
      @session = session
      @nonce_key = "web_ui_#{purpose}_nonce"
      @key = "web_ui:webauthn:#{origin}:#{purpose}:#{user_id}:#{scope}" if user_id.present? && scope.present?
    end

    def party
      return WebAuthn.configuration.relying_party unless @origin

      @party ||= begin
        config = Rails.configuration.x.web_ui_domains
        host = URI.parse(@origin).host
        raise WebAuthn::Error unless config.additional_hosts.include?(host) && host.end_with?(".#{config.rp_id}")

        WebAuthn::RelyingParty.new(id: config.rp_id, name: 'Mastodon', allowed_origins: [@origin], credential_options_timeout: TTL * 1000)
      end
    end

    def issue(challenge)
      return @session[:webauthn_challenge] = challenge unless @origin
      return unless @key

      nonce = SecureRandom.hex(24)
      return unless redis.set(@key, "#{nonce}:#{challenge}", ex: TTL)

      @session[@nonce_key] = nonce
    rescue Redis::BaseError, RedisClient::Error, ConnectionPool::TimeoutError
      nil
    end

    def consume
      return @session[:webauthn_challenge] unless @origin

      nonce = @session.delete(@nonce_key)
      return unless nonce.present? && @key

      redis.eval(CONSUME, keys: [@key], argv: ["#{nonce}:"])
    rescue Redis::BaseError, RedisClient::Error, ConnectionPool::TimeoutError
      nil
    end
  end
end
