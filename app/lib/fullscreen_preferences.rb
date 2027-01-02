# frozen_string_literal: true

module FullscreenPreferences
  MODES = %w(normal card media).freeze

  def self.normalize(mode)
    MODES.include?(mode) ? mode : 'media'
  end

  # Accept retired forms without reintroducing the retired preference.
  def self.accepted_submission?(mode)
    MODES.include?(mode) || mode == 'source'
  end
end
