# frozen_string_literal: true

module LinkCardProviders
  # Each handler owns URL matching, cache compatibility, refresh decisions
  # and conversion to PreviewCard attributes. Unmatched URLs use the
  # standard discovery flow.
  def self.for(url)
    uri = Addressable::URI.parse(url)
    return unless %w(http https).include?(uri.scheme) && uri.userinfo.nil? && uri.port.nil?

    [Twitter].each do |provider|
      handler = provider.match(uri)
      return handler if handler
    end

    nil
  end
end
