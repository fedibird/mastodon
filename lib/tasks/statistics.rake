# frozen_string_literal: true

desc 'Report code statistics (KLOCs, etc)'
task stats: 'mastodon:stats'

namespace :mastodon do
  desc 'Report code statistics (KLOCs, etc)'
  task :stats do
    sh RbConfig.ruby, Rails.root.join('bin/rails').to_s, 'stats'
  end
end
