# frozen_string_literal: true

class Oauth::TokenInfoController < Doorkeeper::TokenInfoController
  private

  def doorkeeper_token
    token = super
    token if token && WebUiDomains::TokenBinding.allowed?(token, WebUiDomains::Middleware.strict_context(request))
  end
end
