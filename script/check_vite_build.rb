# frozen_string_literal: true

# Compare the isolated Vite output with the production Webpacker manifest.
# No Rails boot, fallback compilation or writes to public/.
require 'digest'
require 'json'
require 'set'
require 'yaml'

Dir.chdir(File.expand_path('..', __dir__))
output = 'tmp/vite-build'
vite = JSON.parse(File.read("#{output}/.vite/manifest.json"))
webpack = JSON.parse(File.read('public/packs/manifest.json'))
files = Set.new
vite.each_value do |asset|
  file = asset.fetch('file')
  abort "Invalid Vite path: #{file}" unless file.start_with?('assets/') && !file.split('/').include?('..')

  path = File.join(output, file)
  abort "Missing or empty file: #{file}" unless File.file?(path) && File.size?(path)
  abort "Invalid integrity: #{file}" unless asset.fetch('integrity') == "sha256-#{Digest::SHA256.file(path).base64digest}"

  files << file
end

emitted = Dir.glob('assets/**/*', base: output).reject { |file| File.directory?(File.join(output, file)) }
abort 'Vite output differs from the manifest' unless files == emitted.to_set

vite.each do |key, asset|
  %w(imports dynamicImports).each do |field|
    asset.fetch(field, []).each { |ref| vite.fetch(ref) }
  end
  %w(css assets).each do |field|
    missing = asset.fetch(field, []).reject { |ref| files.include?(ref) }
    abort "Unlisted files for #{key}: #{missing}" unless missing.empty?
  end
end

themes = YAML.safe_load_file('config/themes.yml')
entries = themes.transform_values { |file| "app/javascript/#{file}" }
Dir.glob('app/javascript/packs/**/*.{js,ts,tsx}').each do |path|
  next if path.end_with?('.d.ts')

  entries[path.delete_prefix('app/javascript/packs/').sub(%r{\.[^/]+\z}, '')] = path
end
# Webpack's public path is implicit in Vite. The mailer layout only uses CSS.
entries.delete('public-path')
entries['mailer'] = 'app/javascript/styles/mailer.scss'
locales = Dir.glob('tmp/packs/locale_*.js')
locales.each do |path|
  source = "tmp/vite-packs/#{File.basename(path)}"
  abort "Different locale input: #{path}" unless File.binread(path) == File.binread(source)
  entries[File.basename(path, '.js')] = source
end

abort 'Webpack and Vite entry names differ' unless (webpack.fetch('entrypoints').keys - ['public-path']).sort == entries.keys.sort
abort 'Vite entry sources differ' unless vite.select { |_, asset| asset['isEntry'] }.keys.sort == entries.values.sort

entries.each do |name, source|
  extension = source.end_with?('.scss') ? '.css' : '.js'
  abort "Incorrect entry name: #{name}" unless vite.fetch(source).fetch('name') == name
  abort "Incorrect entry type: #{name}" unless vite.fetch(source).fetch('file').end_with?(extension)
end

# OCR needs the original scripts as standalone URLs, not bundled JS modules.
%w(node_modules/tesseract.js-core/tesseract-core.wasm.js node_modules/tesseract.js/dist/worker.min.js).each do |source|
  path = File.join(output, vite.fetch(source).fetch('file'))
  abort "OCR script changed: #{source}" unless File.binread(source) == File.binread(path)
end

images = webpack.keys.grep(%r{\Amedia/images/}).map { |name| name.sub(%r{\Amedia/}, 'app/javascript/') }
abort 'No Rails images in the Webpack manifest' if images.empty?
abort 'Unexpected Vite image set' unless images.sort == vite.keys.grep(%r{\Aapp/javascript/images/}).sort
images.each do |source|
  file = vite.fetch(source).fetch('file')
  abort "Image changed: #{source}" unless File.binread(source) == File.binread(File.join(output, file))
end

puts "Verified Vite: #{files.size} files, #{entries.size} entries, #{themes.size} themes, #{locales.size} locales, #{images.size} images"
