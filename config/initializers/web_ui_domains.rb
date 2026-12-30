# frozen_string_literal: true

# WebFinger and NodeInfo inherit directly from ActionController::Base.
ActiveSupport.on_load(:action_controller_base) do
  prepend_before_action do |controller|
    WebUiDomains::Federation.reject(controller) if controller.request.get_header(WebUiDomains::Entrance::ORIGIN)
  end
end
