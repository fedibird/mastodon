# frozen_string_literal: true

require_relative '../../lib/mastodon/premailer_webpack_strategy'

build = Rails.configuration.x.vite_build
strategy = defined?(Vite::Release) && build.is_a?(Vite::Release) ? build.mailer_stylesheet : PremailerWebpackStrategy

Premailer::Rails.config.merge!(remove_ids: true,
                               adapter: :nokogiri,
                               generate_text_part: false,
                               strategies: [strategy])
