# frozen_string_literal: true

class Api::Web::BaseController < Api::BaseController
  prepend_before_action :require_entrance_session

  protect_from_forgery with: :exception

  rescue_from ActionController::InvalidAuthenticityToken do
    render json: { error: "Can't verify CSRF token authenticity." }, status: 422
  end

  private

  def require_entrance_session
    return unless request.get_header(WebUiDomains::Entrance::ORIGIN)
    return if request.get? && !doorkeeper_token && !warden.user(:user)
    return if warden.user(:user) && current_session && (!doorkeeper_token || current_session.access_token_id == doorkeeper_token.id)

    head :unauthorized
  end
end
