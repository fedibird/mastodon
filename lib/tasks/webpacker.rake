# frozen_string_literal: true

# Webpacker 5 rejects Yarn >= 4. Keep its Node and binstub checks, but
# require the pinned Yarn version and a compatible linker here.
Rake::Task['webpacker:check_yarn'].clear_actions.enhance do
  require 'open3'

  manager = JSON.parse(Rails.root.join('package.json').read).fetch('packageManager')
  expected = manager.delete_prefix('yarn@').split('+').first
  version, status = Open3.capture2('yarn', '--version')
  abort "Expected Yarn #{expected} on PATH. Run corepack enable yarn." unless status.success? && version.strip == expected

  linker, status = Open3.capture2('yarn', 'config', 'get', 'nodeLinker')
  abort 'Webpacker requires Yarn nodeLinker: node-modules.' unless status.success? && linker.strip == 'node-modules'
rescue Errno::ENOENT
  abort 'Yarn was not found. Run corepack enable yarn.'
end
