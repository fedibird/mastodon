# frozen_string_literal: true

module WebUiDomains
  # Records the request context and always continues.
  #
  # This classifier alone cannot admit an entrance. The installed Entrance
  # middleware supplies the boot gate before the cookie session store.
  class Middleware
    CONTEXT_KEY = 'web_ui_domains.context'

    # Only the server's request context can opt a document into strict mode.
    def self.strict_context(request)
      context = request.get_header(CONTEXT_KEY)
      context if context&.strict_mode?
    end

    def self.assets(request)
      return unless request

      context = strict_context(request)
      request.env['web_ui_domains.assets'] ||= context.asset_policy if context
    end

    def initialize(app)
      @app = app
    end

    def call(env)
      env[CONTEXT_KEY] = RequestContext.build(ActionDispatch::Request.new(env))
      @app.call(env)
    end
  end
end
