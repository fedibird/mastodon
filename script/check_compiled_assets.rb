# frozen_string_literal: true

require 'digest'
require 'json'
require 'nokogiri'
require 'set'
require 'yaml'

# Run after assets:precompile in a clean checkout. Never boot Rails or compile
# missing packs while checking the files a deployment would actually serve.
Dir.chdir(File.expand_path('..', __dir__))
directory = { 'test' => 'packs-test', 'production' => 'packs' }.fetch(ENV.fetch('RAILS_ENV'))
manifest = JSON.parse(File.read("public/#{directory}/manifest.json"))
entries = manifest.delete('entrypoints') { abort 'Missing entrypoints in manifest' }

def check_integrity!(asset, digest)
  abort "Invalid integrity for #{asset.fetch('src')}" unless asset.fetch('integrity') == "sha256-#{digest}"
end

if directory == 'packs'
  # offline-plugin embeds the intermediate worker after its generated metadata.
  worker = manifest.delete('__offline_serviceworker') { abort 'Missing offline worker in manifest' }
  header, _, payload = File.binread('public/sw.js').partition("\n\n")
  abort 'Missing offline worker payload' unless header.start_with?('var __wpo') && !payload.empty?
  check_integrity!(worker, Digest::SHA256.base64digest(payload))
end

sources = Set.new
manifest.each_value do |asset|
  src = asset.fetch('src')
  abort "Unexpected asset path #{src}" unless src.start_with?("/#{directory}/") && !src.split('/').include?('..')
  path = "public#{src}"
  abort "Missing or empty asset #{path}" unless File.file?(path) && File.size?(path)
  check_integrity!(asset, Digest::SHA256.file(path).base64digest)
  sources << src
end

entries.each do |name, entry|
  refs = entry.fetch('assets').values.flatten
  abort "Missing asset reference in #{name}" if refs.empty? || refs.any? { |src| !sources.include?(src) }
end

def check_entry!(manifest, entries, name, type)
  src = manifest.fetch("#{name}.#{type}").fetch('src')
  refs = entries.fetch(name).fetch('assets').fetch(type)
  abort "Entry #{name} does not reference #{src}" unless refs.include?(src)
end

themes = YAML.safe_load_file('config/themes.yml').keys
themes.each { |name| check_entry!(manifest, entries, name, 'css') }
packs = Dir.glob('**/*.{js,ts,tsx}', base: 'app/javascript/packs').filter_map do |path|
  # Match Webpack's path-complete-extname and skip type declarations.
  path.sub(%r{\.[^/]+\z}, '') unless path.end_with?('.d.ts')
end
locales = Dir.glob('app/javascript/mastodon/locales/*.json').reject { |path| path.match?(/defaultMessages|whitelist/) }
packs.concat(locales.map { |path| "locale_#{File.basename(path, '.json')}" })
(packs | %w(application public error locale_en locale_ja)).each { |name| check_entry!(manifest, entries, name, 'js') }

page = Nokogiri::HTML(File.read('public/500.html'))
refs = page.css('script[src], link[rel="stylesheet"]').map { |tag| tag['src'] || tag['href'] }
required = %w(common.js error.js common.css default.css).map { |name| manifest.fetch(name).fetch('src') }
abort 'Invalid 500.html asset references' unless (required - refs).empty? && refs.all? { |src| sources.include?(src) }

puts "Verified #{directory}: #{manifest.size} assets, #{entries.size} entries, #{themes.size} themes, #{locales.size} locales"
