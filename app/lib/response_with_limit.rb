# frozen_string_literal: true

class ResponseWithLimit
  def initialize(response, limit, allowed_image_types: nil)
    @response = response
    @limit = limit
    @allowed_image_types = allowed_image_types
  end

  attr_reader :response, :limit, :allowed_image_types
end
