# frozen_string_literal: true

module WebUiDomains
  # A queued job can outlive a session or a change to the entrance list.
  # Check the persisted subscription before serializing any credentials.
  class PushContext
    attr_reader :access_origin

    def self.for(subscription, notification)
      token = subscription.access_token
      return if subscription.access_token_id && !token&.accessible?

      owner = subscription.user || subscription.session_activation&.user
      return unless owner && owner.account_id == notification.account_id
      return if token && token.resource_owner_id != owner.id

      unless token&.requires_session?
        # Filter by the indexed user_id before checking the legacy link.
        return if owner.session_activations.where(web_push_subscription_id: subscription.id).where.not(issued_origin: nil).exists?

        return new
      end

      return unless Gate.current.enabled? && subscription.user_id == token.resource_owner_id

      activation = SessionActivation.find_by(access_token_id: token.id)
      return unless activation && activation.web_push_subscription_id == subscription.id

      config = Rails.configuration.x.web_ui_domains
      return unless config.additional_hosts.any? { |host| activation.issued_origin == "https://#{host}" }

      context = new(activation.issued_origin, config)
      context if TokenBinding.allowed?(token, context)
    end

    def initialize(origin = nil, config = nil)
      @access_origin = origin
      @assets = AssetPolicy.new(self, config) if origin
    end

    def project(value)
      @assets ? @assets.project(value) : value
    end

    def policy
      { origin: access_origin, entrances: @assets.hosts, dedicated: [@assets.cdn, *@assets.storage].compact }
    end
  end
end
