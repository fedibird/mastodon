# frozen_string_literal: true

require 'pathname'
require_relative 'pack_helper'
require_relative 'mailer_stylesheet'

module Vite
  # A production process keeps the same parsed manifest for its entire life.
  # Only the deployment selects a release. Never follow a shared "current" file.
  class Release
    SCRIPTS = %w(about admin application embedded_settings emoji_mutes error personal_emoji_sets public share two_factor_authentication).freeze
    PRELOADS = %w(getting_started compose home_timeline notifications).freeze

    attr_reader :manifest, :mailer_stylesheet

    def initialize(path, locales:, themes:, asset_host:)
      path = Pathname.new(path)
      match = /\A([0-9a-f]{64})\.json\z/.match(path.basename.to_s)
      raise ArgumentError, 'Expected an absolute Vite manifest path ending in <sha256>.json' unless path.absolute? && match
      raise ArgumentError, 'Expected a regular Vite manifest file' unless path.lstat.file?

      @manifest = Manifest.new(path, expected_sha256: match[1])
      check_entries(locales, themes)
      @mailer_stylesheet = MailerStylesheet.new(path.dirname.parent.join('public'), manifest.entry('mailer', '.css'), asset_host)
      freeze
    end

    private

    def check_entries(locales, themes)
      raise ArgumentError, 'Missing shared Vite styles' if manifest.common_styles.empty?

      SCRIPTS.each { |name| manifest.entry(name, '.js') }
      locales.each { |locale| manifest.entry("locale_#{locale}", '.js') }
      themes.each { |theme| manifest.entry(theme, '.css') }
      PRELOADS.each { |name| manifest.feature("features/#{name}.js") }
      %w(logo.svg mailer/logo_full.png mailer/logo_transparent.png).each { |name| manifest.image(name) }
    end
  end
end
