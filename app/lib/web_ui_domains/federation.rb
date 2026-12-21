# frozen_string_literal: true

module WebUiDomains
  # Called after routing, before controller authentication and signature
  # processing. A JSON representation of a REST or settings route stays local.
  module Federation
    DUAL = %w(accounts statuses follower_accounts following_accounts emojis tags).freeze
    TYPES = %r{application/(?:activity\+json|ld\+json|jrd\+json)}i

    def self.protocol_request?(controller)
      path = controller.controller_path
      # The long-form embed route inherits the HTML action from StatusesController.
      path = 'statuses' if path == 'activitypub/statuses' && controller.action_name == 'embed'
      return true if path.start_with?('activitypub/', 'well_known/') || %w(instance_actors emoji_reactions generators).include?(path)
      return false unless DUAL.include?(path)
      return false if path == 'statuses' && controller.action_name == 'history'

      request = controller.request
      formats = [Mime[:html], Mime[:json]]
      formats << Mime[:rss] if %w(accounts tags).include?(path)
      request.negotiate_mime(formats) == Mime[:json] || request.get_header('HTTP_ACCEPT').to_s.match?(TYPES)
    end

    def self.reject(controller)
      return unless protocol_request?(controller)

      request = controller.request
      return controller.head(:not_found) unless request.get? || request.head?

      context = Middleware.strict_context(request)
      path = request.path.gsub(/[<>\r\n]/, '')
      controller.response.headers['Link'] = %(<#{context.canonical_origin}#{path}>; rel="canonical")
      controller.head :not_acceptable
    end
  end
end
