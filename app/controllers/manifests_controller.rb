# frozen_string_literal: true

class ManifestsController < ApplicationController
  skip_before_action :store_current_location
  skip_before_action :require_functional!

  def show
    context = WebUiDomains::Middleware.strict_context(request)
    expires_in 3.minutes, public: true unless context
    render json: InstancePresenter.new, serializer: ManifestSerializer, root: 'instance', web_ui_context: context
  end
end
