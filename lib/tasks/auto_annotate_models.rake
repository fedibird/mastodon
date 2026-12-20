# frozen_string_literal: true

if Rails.env.development?
  # Keep the existing migration opt-outs alongside AnnotateRb's switch.
  skip_annotation = ENV.values_at('ANNOTATE_SKIP_ON_DB_MIGRATE', 'skip_on_db_migrate').any? do |value|
    /\A(true|t|yes|y|1)\z/i.match?(value)
  end

  if !skip_annotation && ENV['ANNOTATERB_SKIP_ON_DB_TASKS'].nil?
    require 'annotate_rb'
    AnnotateRb::Core.load_rake_tasks
  end
end
