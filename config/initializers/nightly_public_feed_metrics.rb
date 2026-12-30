# frozen_string_literal: true

# Only on the pinned Nightly release. Never log request data or cache keys.
if ENV['FEDIBIRD_PUBLIC_TIMELINE_CACHE'] == 'true'
  ActiveSupport::Notifications.subscribe('anonymous_page.public_feed') do |*args|
    Rails.logger.info(args.last.fetch(:hit) ? 'nightly_public_feed_1073 hit' : 'nightly_public_feed_1073 miss')
  rescue StandardError
    # Telemetry must never interrupt a response.
    nil
  end
end
