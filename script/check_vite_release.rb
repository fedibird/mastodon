# frozen_string_literal: true

# Boot each configuration in its own production Rails process after staging.
abort 'Expected production' unless Rails.env.production?

require 'nokogiri'

helpers = ApplicationController.helpers
mailer = ApplicationMailer.view_context_class
abort 'Development asset server in production' if Rails.application.middleware.any? { |entry| entry.klass.name == 'Vite::Development::Assets' }

unless ENV.key?('FEDIBIRD_VITE_MANIFEST')
  abort 'Expected Webpacker by default' unless helpers.method(:javascript_pack_tag).owner == Webpacker::HelperExtensions
  abort 'Expected Webpacker mailer styles' unless mailer.instance_method(:stylesheet_pack_tag).owner == Webpacker::HelperExtensions
  puts 'Verified default Webpacker production boot'
  exit
end

abort 'Expected Vite mailer styles' unless mailer.instance_method(:stylesheet_pack_tag).owner == Vite::PackHelper

manifest = Rails.configuration.x.vite_build.manifest
template = <<~ERB
  <%= javascript_pack_tag 'locale_ja' %>
  <%= javascript_pack_tag 'application' %>
  <%= stylesheet_pack_tag 'default' %>
  <%= preload_pack_asset 'features/notifications.js' %>
  <%= image_pack_tag 'logo.svg' %>
ERB

renderer = ApplicationController.renderer.new(http_host: 'ci.example.test', https: true)
html = Nokogiri::HTML.fragment(renderer.render(inline: template, layout: false))
host = ENV.fetch('CDN_HOST', '')
scripts = html.css('script[type="module"]')
abort 'Expected locale and application modules' unless scripts.size == 2
tags = [
  [scripts.first, 'src', manifest.entry('locale_ja', '.js')],
  [scripts.last, 'src', manifest.entry('application', '.js')],
  [html.at_css('link[rel="stylesheet"]'), 'href', manifest.entry('default', '.css')],
  [html.at_css('link[rel="modulepreload"]'), 'href', manifest.feature('features/notifications.js')],
]
tags.each do |tag, attribute, asset|
  abort "Incorrect URL for #{asset.path}" unless tag && tag[attribute] == host + asset.path
  abort "Incorrect SRI for #{asset.path}" unless tag['integrity'] == asset.integrity && tag['crossorigin'] == 'anonymous'
end
abort 'Incorrect logo' unless html.at_css('img')['src'] == host + manifest.image('logo.svg').path

# Exercise the real Haml layout and Premailer interceptor without opening SMTP.
class ViteReleaseCheckMailer < NotificationMailer
  self.delivery_method = :test

  def probe
    mail(to: 'nobody@example.test', subject: 'Vite release check') do |format|
      format.html { render inline: 'Vite release check', layout: 'mailer' }
    end
  end
end

abort 'Unexpected local Vite public directory' if Rails.public_path.join('vite').exist?

delivery = ViteReleaseCheckMailer.probe
abort 'Expected in-memory delivery' unless delivery.message.delivery_method.is_a?(Mail::TestMailer)

delivery.deliver_now
message = ActionMailer::Base.deliveries.fetch(0)
email = Nokogiri::HTML((message.html_part || message).body.decoded)
abort 'Mailer stylesheet was not inlined' unless email.at_css('table.email-table')&.[]('style')&.match?(/width:\s*100%/)
abort 'Unexpected linked stylesheet' if email.at_css('link[rel="stylesheet"]')

puts "Verified pinned Vite production boot, module order, SRI and inlined mail CSS (#{host.empty? ? 'local' : 'CDN'})"
