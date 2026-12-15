# frozen_string_literal: true

# Run with rails runner in the test environment after both builds. The
# temporary controller is never routed and uses the application's Haml files.
abort 'Use RAILS_ENV=test' unless Rails.env.test?

require 'digest'
require 'nokogiri'
require_relative '../lib/vite/pack_helper'

class ViteViewCheckController < ApplicationController
  MANIFEST = Vite::Manifest.new(Rails.root.join('tmp/vite-build/.vite/manifest.json'))

  helper Vite::PackHelper
  helper do
    def vite_manifest
      MANIFEST
    end

    def current_theme
      'system'
    end

    def render_initial_state
      ''
    end

    def render_navigation
      ''
    end

    def current_user
      nil
    end

    def current_account
      nil
    end

    def user_signed_in?
      false
    end

    def embedded_settings_screen
      'test'
    end

    def embedded_settings_title
      'test'
    end

    def embedded_settings_home
      '/'
    end
  end
end

class ViteViewCheck
  PAGES = {
    'home' => %w(locale_ja application),
    'public' => %w(locale_ja public),
    'admin' => %w(locale_ja public admin),
    'embedded_settings' => %w(locale_ja public admin embedded_settings),
    'embedded' => %w(locale_ja public),
    'error' => %w(error),
    'mailer' => [],
  }.freeze
  FEATURES = %w(getting_started compose home_timeline notifications).freeze
  ORIGIN = 'https://app.example.test'

  def initialize(host)
    @host = host.to_s
    @manifest = ViteViewCheckController::MANIFEST
    @digests = {}
    ViteViewCheckController.asset_host = host
    @renderer = ViteViewCheckController.renderer.new(http_host: 'app.example.test', https: true)
  end

  def run
    check_common_styles
    PAGES.each do |page, scripts|
      @page = page
      options = page == 'home' ? { template: 'home/index', layout: 'application' } : { inline: 'test', layout: page }
      html = Nokogiri::HTML(@renderer.render(**options))

      check_scripts(html, scripts)
      check_styles(html)
      check_images(html)
    end
    @page = 'preview'
    check_preview
  end

  private

  def check_common_styles
    styles = @manifest.common_styles.map do |asset|
      Rails.root.join('tmp/vite-build', asset.path.delete_prefix('/vite/')).read
    end
    raise 'Missing shared styles' unless styles.any? { |css| css.include?('FontAwesome') } && styles.any? { |css| css.include?('react-datepicker') }

    %w(about admin application embedded_settings emoji_mutes error personal_emoji_sets public share two_factor_authentication).each do |name|
      raise "Unlinked stylesheet for #{name}" unless (@manifest.styles_for(name) - @manifest.common_styles).empty?
    end
  end

  def check_scripts(html, scripts)
    tags = html.css('script[src]')
    check_tags(tags, scripts.map { |name| @manifest.entry(name, '.js') }, 'src')
    raise 'Unordered module scripts' unless tags.all? { |tag| tag['type'] == 'module' && !tag.key?('async') }

    features = @page == 'home' ? FEATURES.map { |name| @manifest.feature("features/#{name}.js") } : []
    check_tags(html.css('link[rel="modulepreload"]'), features, 'href')
  end

  def check_styles(html)
    tags = html.css('link[rel="stylesheet"]').reject { |tag| tag['id'] == 'inert-style' }
    if @page == 'mailer'
      check_tags(tags, [@manifest.entry('mailer', '.css')], 'href')
    elsif %w(error embedded).include?(@page)
      check_tags(tags, @manifest.common_styles + [@manifest.entry(Setting.default_settings['theme'], '.css')], 'href')
    else
      check_tags(tags, @manifest.common_styles + system_styles, 'href')
      check_media(tags.last(2))
      raise 'Missing active theme' unless tags.last(2).all? { |tag| tag.key?('data-active-theme') }
    end
  end

  def check_preview
    html = Nokogiri::HTML.fragment(@renderer.render(inline: "<%= theme_stylesheet_tags 'system', preview: true %>"))
    tags = html.css('link[rel="preload"][as="style"][data-theme-preview="system"]')
    check_tags(tags, system_styles, 'href')
    check_media(tags)
  end

  def system_styles
    %w(default mastodon-light).map { |name| @manifest.entry(name, '.css') }
  end

  def check_media(tags)
    expected = ['not all and (prefers-color-scheme: light)', '(prefers-color-scheme: light)']
    raise 'Incorrect system theme media' unless tags.map { |tag| tag['media'] } == expected
  end

  def check_images(html)
    case @page
    when 'home', 'admin'
      raise 'Missing logo' unless html.at_css('img')['src'] == @host + @manifest.image('logo.svg').path
    when 'mailer'
      host = @host.empty? ? ORIGIN : @host
      paths = %w(logo_full logo_transparent).map { |name| host + @manifest.image("mailer/#{name}.png").path }
      raise 'Incorrect mail images' unless html.css('img').map { |tag| tag['src'] } == paths
    end
  end

  def check_tags(tags, assets, attribute)
    raise "Incorrect tag count for #{@page}" unless tags.size == assets.size

    tags.zip(assets).each do |tag, asset|
      raise "Incorrect URL for #{@page}: #{tag[attribute]}" unless tag[attribute] == @host + asset.path
      raise "Incorrect CORS mode for #{@page}" unless tag['crossorigin'] == 'anonymous'
      digest = @digests[asset.path] ||= Digest::SHA256.file(Rails.root.join('tmp/vite-build', asset.path.delete_prefix('/vite/'))).base64digest
      raise "Incorrect integrity for #{@page}" unless tag['integrity'] == "sha256-#{digest}"
    end
  end
end

raise 'Vite leaked into application helpers' if ApplicationController.helpers.is_a?(Vite::PackHelper)

I18n.with_locale(:ja) do
  [nil, 'https://cdn.example.test/prefix'].each { |host| ViteViewCheck.new(host).run }
end

puts 'Verified Vite Rails views: 7 layouts, system theme preview, local and CDN paths'
