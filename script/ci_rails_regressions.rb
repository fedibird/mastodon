# frozen_string_literal: true

require 'json'
require 'open3'
require 'securerandom'
require 'tempfile'

abort 'Run with RAILS_ENV=test' unless ENV['RAILS_ENV'] == 'test'

Dir.chdir(File.expand_path('..', __dir__))

# These files run against the compiled test assets. Keep the list explicit so
# that deleting or renaming a file cannot silently reduce regression coverage.
files = %w(
  spec/controllers/activitypub/inboxes_controller_spec.rb
  spec/controllers/activitypub/statuses_controller_spec.rb
  spec/controllers/admin/custom_emojis_controller_spec.rb
  spec/controllers/admin/dashboard_controller_spec.rb
  spec/controllers/admin/online_activity_spec.rb
  spec/controllers/admin/two_factor_authentications_controller_spec.rb
  spec/controllers/auth/sessions_controller_spec.rb
  spec/controllers/settings/preferences/appearance_controller_spec.rb
  spec/controllers/settings/two_factor_authentication/confirmations_controller_spec.rb
  spec/controllers/settings/two_factor_authentication/otp_authentication_controller_spec.rb
  spec/controllers/settings/two_factor_authentication/recovery_codes_controller_spec.rb
  spec/controllers/settings/two_factor_authentication/webauthn_credentials_controller_spec.rb
  spec/controllers/settings/two_factor_authentication_methods_controller_spec.rb
  spec/controllers/statuses_controller_spec.rb
  spec/helpers/admin/action_review_helper_spec.rb
  spec/initializers/active_record_encryption_spec.rb
  spec/initializers/webauthn_spec.rb
  spec/integration/rack_compatibility_spec.rb
  spec/config/online_activity_scheduler_deployment_spec.rb
  spec/integration/sidekiq_scheduler_spec.rb
  spec/integration/union_queries_spec.rb
  spec/lib/active_record/batches_spec.rb
  spec/lib/activitypub/activity/delete_spec.rb
  spec/lib/activitypub/inbox_timing_spec.rb
  spec/lib/activitypub/linked_data_signature_spec.rb
  spec/lib/cache_buster_spec.rb
  spec/lib/emoji_mutes/consistency_spec.rb
  spec/lib/emoji_mutes/preference_spec.rb
  spec/lib/emoji_mutes/reaction_projection_spec.rb
  spec/lib/filter_matches_body_limit_spec.rb
  spec/lib/language_detector_spec.rb
  spec/lib/preview_card_image_guard_spec.rb
  spec/lib/private_address_check_spec.rb
  spec/lib/request_pool_spec.rb
  spec/lib/request_spec.rb
  spec/lib/request_transport_spec.rb
  spec/lib/http_uri_error_compatibility_spec.rb
  spec/lib/connection_pool/shared_connection_pool_spec.rb
  spec/lib/mastodon/premailer_stylesheet_spec.rb
  spec/lib/mastodon/sidekiq7_timestamps_spec.rb
  spec/lib/rss/serializer_spec.rb
  spec/lib/vite/development_spec.rb
  spec/lib/vite/manifest_spec.rb
  spec/lib/vite/release_spec.rb
  spec/lib/webauthn/legacy_credential_compatibility_spec.rb
  spec/mailers/admin_mailer_spec.rb
  spec/mailers/notification_mailer_spec.rb
  spec/mailers/user_mailer_spec.rb
  spec/models/custom_emoji_size_spec.rb
  spec/models/enum_compatibility_spec.rb
  spec/models/media_attachment_cache_buster_spec.rb
  spec/models/preview_card_remote_image_spec.rb
  spec/models/session_activation_spec.rb
  spec/models/user_otp_spec.rb
  spec/models/webauthn_credentials_spec.rb
  spec/policies/status_policy_spec.rb
  spec/requests/activitypub/suspended_status_activity_spec.rb
  spec/requests/api/v1/emoji_mute_notifications_spec.rb
  spec/requests/api/v1/fedibird/emoji_mute_preference_spec.rb
  spec/requests/api/v1/fedibird/emoji_mutes_spec.rb
  spec/requests/api/v1/timelines/page_link_lookups_spec.rb
  spec/requests/statsd_instrumentation_spec.rb
  spec/requests/web_ui_domains_session_spec.rb
  spec/requests/web_ui_domains_token_spec.rb
  spec/script/summarize_inbox_timing_spec.rb
  spec/serializers/initial_state_serializer_spec.rb
  spec/serializers/rss/tag_serializer_spec.rb
  spec/serializers/web/admin_notification_title_spec.rb
  spec/serializers/web/notification_serializer_spec.rb
  spec/services/activitypub/outgoing_rdf_contract_spec.rb
  spec/services/activitypub/outgoing_rdf_extensions_spec.rb
  spec/services/activitypub/process_collection_service_spec.rb
  spec/services/emoji_mute_reactions_spec.rb
  spec/services/expiry_activity_regression_spec.rb
  spec/services/expiry_delete_ordering_spec.rb
  spec/services/expiry_delete_regression_spec.rb
  spec/services/external_bridge/rss_fetch_spec.rb
  spec/services/external_bridge/rss_receive_limit_spec.rb
  spec/services/expiry_serializer_followup_spec.rb
  spec/services/fetch_link_card_twitter_spec.rb
  spec/services/follow_import/load_snapshot_spec.rb
  spec/services/post_drafts/feature_spec.rb
  spec/services/post_drafts/web_session_spec.rb
  spec/services/group_creation_icons/storage_spec.rb
  spec/services/group_creation_icons/swift_integration_spec.rb
  spec/services/remove_status_service_spec.rb
  spec/workers/digest_mailer_worker_spec.rb
  spec/workers/media_cache_purge_worker_spec.rb
  spec/workers/scheduler/online_activity_scheduler_spec.rb
)

def verify_regressions(files, settings = {})
  Tempfile.create(['rails-regressions', '.json']) do |output|
    output.close
    success = system(settings, 'bundle', 'exec', 'rspec', '--seed', '301', '--format', 'progress', '--format', 'json', '--out', output.path, *files)
    abort 'RSpec failed' unless success

    report = JSON.parse(File.read(output.path))
    examples = report.fetch('examples')
    summary = report.fetch('summary')
    abort 'Empty or incomplete RSpec report' if examples.empty? || examples.size != summary.fetch('example_count')
    abort 'Expected every example to pass' unless examples.all? { |example| example.fetch('status') == 'passed' }

    missing = files - examples.map { |example| example.fetch('file_path').delete_prefix('./') }
    abort "No examples ran for #{missing.join(', ')}" unless missing.empty?

    puts "Verified #{examples.size} examples in #{files.size} regression files"
  end
end

verify_regressions(files)

# Boot a second process with disposable keys. The legacy OTP fixtures must
# still decrypt and new OTPs must still use the existing encrypted columns.
temporary_settings = {
  'CI_CHECK_AR_ENCRYPTION' => '1',
  'ACTIVE_RECORD_ENCRYPTION_PRIMARY_KEY' => SecureRandom.hex(32),
  'ACTIVE_RECORD_ENCRYPTION_DETERMINISTIC_KEY' => SecureRandom.hex(32),
  'ACTIVE_RECORD_ENCRYPTION_KEY_DERIVATION_SALT' => SecureRandom.hex(32),
}
otp_files = %w(
  spec/controllers/admin/two_factor_authentications_controller_spec.rb
  spec/controllers/auth/sessions_controller_spec.rb
  spec/controllers/settings/two_factor_authentication/confirmations_controller_spec.rb
  spec/controllers/settings/two_factor_authentication/otp_authentication_controller_spec.rb
  spec/controllers/settings/two_factor_authentication/recovery_codes_controller_spec.rb
  spec/controllers/settings/two_factor_authentication_methods_controller_spec.rb
  spec/initializers/active_record_encryption_spec.rb
  spec/models/user_otp_spec.rb
)
verify_regressions(otp_files, temporary_settings)

# Rails 8.1 dropped the built-in Rake task. Exercise the compatibility
# entrypoint and ensure our extra directories are counted exactly once.
output, result = Open3.capture2(Gem.ruby, Gem.bin_path('rake', 'rake'), 'stats')
abort 'rake stats failed' unless result.success?

labels = output.lines.filter_map { |line| line.split('|')[1]&.strip }
['App Libraries', 'Presenters', 'Services', 'Validators', 'Workers'].each do |label|
  abort "Expected one statistics row for #{label}" unless labels.count(label) == 1
end
puts 'Verified rake stats with all five application directories'
