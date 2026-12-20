# frozen_string_literal: true

abort 'Expected Rails development' unless Rails.env.development?

helpers = ApplicationController.helpers
middleware = Rails.application.middleware.map { |entry| entry.klass.name }
unless ENV['FEDIBIRD_VITE'] == 'true'
  abort 'Expected Webpacker by default' unless helpers.method(:javascript_pack_tag).owner == Webpacker::HelperExtensions
  abort 'Unexpected Vite middleware' if middleware.include?('Vite::Development::Assets')
  puts 'Verified default Webpacker development boot'
  return
end

abort 'Expected Vite mailer styles' unless ApplicationMailer.view_context_class.instance_method(:stylesheet_pack_tag).owner == Vite::PackHelper

build = Rails.configuration.x.vite_build
app = build.manifest.entry('application', '.js')
abort 'Expected Vite application module' unless helpers.javascript_pack_tag('application').include?(app.path)
abort 'Expected Vite styles' unless helpers.stylesheet_pack_tag('common').include?('/vite/assets/')
abort 'Expected Vite logo' unless helpers.asset_pack_path('media/images/logo.svg').start_with?('/vite/assets/')

client = Rack::MockRequest.new(Rails.application)
headers = { 'HTTP_HOST' => 'localhost', 'HTTPS' => 'on' }
chunks = JSON.parse(build.root.join('.vite/manifest.json').read)
chunks.each_value do |chunk|
  file = chunk.fetch('file')
  response = client.get("/vite/#{file}", headers)
  abort "Could not serve #{file}" unless response.status == 200
  abort "Wrong content for #{file}" unless "sha256-#{Digest::SHA256.base64digest(response.body)}" == chunk.fetch('integrity')
  abort "Unexpected caching for #{file}" unless response['Cache-Control'] == 'no-store'
end

abort 'Expected a JavaScript MIME type' unless client.head(app.path, headers)['Content-Type'].include?('javascript')
abort 'Expected a CSS MIME type' unless client.head(build.manifest.common_styles.first.path, headers)['Content-Type'].include?('text/css')
abort 'Exposed Vite manifest' unless client.get('/vite/.vite/manifest.json', headers).status == 404
abort 'Accepted POST to Vite middleware' unless client.post(app.path, headers).status == 405

puts "Verified Vite development helpers and #{chunks.size} manifest records through Rails"
