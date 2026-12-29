# frozen_string_literal: true

class Oauth::TokensController < Doorkeeper::TokensController
  def revoke
    unsubscribe_for_token if token && authorized? && token.accessible?
    super
  end

  private

  def token
    candidate = super
    candidate unless candidate&.requires_session?
  end

  def unsubscribe_for_token
    Web::PushSubscription.where(access_token_id: token.id).delete_all
  end
end
