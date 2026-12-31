# frozen_string_literal: true

# Host configuration is built before Rails sets up the reloadable autoloader.
require_relative '../../app/lib/web_ui_domains'
require_relative '../../app/lib/web_ui_domains/configuration'
require_relative '../../app/lib/web_ui_domains/configured_domains'
require_relative '../../app/lib/web_ui_domains/host_authorization_list'
require_relative '../../app/lib/web_ui_domains/hostname'

port     = ENV.fetch('PORT', 3000)
host     = ENV.fetch('LOCAL_DOMAIN') { "localhost:#{port}" }
web_host = ENV.fetch('WEB_DOMAIN') { host }

alternate_domains = ENV.fetch('ALTERNATE_DOMAINS', '').split(/\s*,\s*/)

Rails.application.configure do
  https = Rails.env.production? || ENV['LOCAL_HTTPS'] == 'true'

  config.x.local_domain = host
  config.x.web_domain   = web_host
  config.x.use_https    = https
  config.x.use_s3       = ENV['S3_ENABLED'] == 'true'
  config.x.use_swift    = ENV['SWIFT_ENABLED'] == 'true'

  config.x.alternate_domains = alternate_domains

  # A candidate list on its own never opens an entrance.
  config.x.web_ui_domains = WebUiDomains::Configuration.load!(
    ENV.fetch('WEB_UI_DOMAINS', nil),
    enabled: ENV['WEB_UI_DOMAINS_ENABLED'] == 'true',
    streaming_url: ENV.fetch('STREAMING_API_BASE_URL', nil),
    domains: WebUiDomains::ConfiguredDomains.new(
      local_domain: host,
      web_domain: web_host,
      alternate_domains: alternate_domains,
      use_https: https
    )
  )

  config.action_mailer.default_url_options = { host: web_host, protocol: https ? 'https://' : 'http://', trailing_slash: false }

  config.x.streaming_api_base_url = ENV.fetch('STREAMING_API_BASE_URL') do
    if Rails.env.production?
      "ws#{https ? 's' : ''}://#{web_host}"
    else
      "ws://#{ENV['REMOTE_DEV'] == 'true' ? host.split(':').first : 'localhost'}:4000"
    end
  end

  unless Rails.env.test?
    config.hosts.concat(
      WebUiDomains::HostAuthorizationList.legacy(
        local_domain: host,
        web_domain: web_host,
        alternate_domains: alternate_domains
      )
    )
    config.hosts.concat(config.x.web_ui_domains.authorized_hosts)
    config.host_authorization = { exclude: ->(request) { request.path == '/health' } }
  end

  if config.x.web_ui_domains.additional_hosts.any?
    domains = config.x.web_ui_domains
    Rails.logger.info("WEB_UI_DOMAINS candidates=#{domains.additional_hosts.size} active=#{domains.authorized_hosts.size}")
  end
end
