# frozen_string_literal: true

module WebUiDomains
  # Installed outside Cookies. Only the server gate can enable this path.
  class Entrance
    ORIGIN = 'web_ui_domains.session_origin'
    COOKIE_KEYS = %w(_mastodon_session _session_id remember_user_token __Host-mastodon_session __Host-session_id).freeze
    SALTS = %w(signed_cookie_salt encrypted_cookie_salt encrypted_signed_cookie_salt authenticated_encrypted_cookie_salt).freeze

    def initialize(app)
      @app = app
    end

    def call(env)
      gate = Gate.current
      return @app.call(env) unless gate.enabled?

      request = ActionDispatch::Request.new(env)
      # HostAuthorization excludes this liveness probe, including loopback checks.
      return @app.call(env) if (request.get? || request.head?) && request.path == '/health'

      context = RequestContext.build(request, gate: gate)
      env[Middleware::CONTEXT_KEY] = context
      return denied(403) unless context.forwarding_consistent? && %i(legacy strict).include?(context.mode)
      return denied(400) if duplicate_cookies?(env['HTTP_COOKIE'])
      return @app.call(env) unless context.strict_mode?

      origin = context.access_origin
      return denied(404) if external_auth?(request.path)
      return denied(404) if request.post? && request.path.match?(%r{/(?:inbox|claim)(?:[./]|$)})
      return denied(403) unless origin_allowed?(request, origin)

      env[ORIGIN] = origin
      SALTS.each do |key|
        name = "action_dispatch.#{key}"
        env[name] = "#{env.fetch(name)}/web-ui/#{origin}"
      end

      status, headers, body = @app.call(env)
      headers['cache-control'] = 'private, no-store'
      [status, headers, body]
    end

    private

    def denied(status)
      [status, { 'cache-control' => 'private, no-store' }, []]
    end

    def duplicate_cookies?(raw)
      keys = raw.to_s.split(';').map { |item| item.partition('=').first.strip }
      keys.tally.any? { |key, count| count > 1 && COOKIE_KEYS.include?(key) }
    end

    def external_auth?(path)
      path.match?(%r{\A/(?:auth/(?:auth|saml|cas)|oauth/bluesky|settings/external_services/bluesky/(?:authorize|callback))(?:[./]|$)})
    end

    def origin_allowed?(request, origin)
      return true if request.get? || request.head? || request.options?
      return true if request.path.match?(%r{\A/api/(?:v[0-9]+|pleroma)/})
      return request.origin == origin unless request.origin.nil?

      uri = URI.parse(request.referer.to_s)
      uri.is_a?(URI::HTTPS) && !uri.userinfo && uri.origin == origin
    rescue URI::InvalidURIError
      false
    end
  end
end
