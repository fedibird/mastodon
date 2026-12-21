# frozen_string_literal: true

module WebUiDomains
  # CookieStore reads its own @key, not rack.session.options[:key].
  class SessionStore
    def initialize(app, options = {})
      @legacy = ActionDispatch::Session::CookieStore.new(app, options.dup)
      @strict = ActionDispatch::Session::CookieStore.new(
        app, key: '__Host-mastodon_session', path: '/', secure: true, httponly: true, same_site: :lax
      )
    end

    def call(env)
      store = env[Entrance::ORIGIN] ? @strict : @legacy
      store.call(env)
    end
  end
end
