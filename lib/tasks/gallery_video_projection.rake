# frozen_string_literal: true

namespace :gallery_video_projection do
  desc 'Backfill one bounded gallery video candidate batch (repeat until backfill_complete; does not enable reads)'
  task :backfill_batch, [:size] => :environment do |_task, args|
    size = Integer(args[:size] || 200)
    raise ArgumentError, 'size outside 1..1000' unless (1..1000).cover?(size)

    result = ApplicationRecord.transaction do
      ApplicationRecord.connection.execute("SET LOCAL lock_timeout = '2s'")
      ApplicationRecord.connection.execute("SET LOCAL statement_timeout = '30s'")
      ApplicationRecord.connection.select_value("SELECT gallery_video_backfill_batch(#{size})")
    end
    puts "Processed #{result} pairs; backfill_complete=#{GalleryVideoProjectionState.find(1).backfill_complete}; readiness unchanged."
  end

  desc 'Reconcile one bounded candidate batch (after backfill, readiness off)'
  task :reconcile_batch, [:size] => :environment do |_task, args|
    size = Integer(args[:size] || 200)
    raise ArgumentError, 'size outside 1..1000' unless (1..1000).cover?(size)

    result = ApplicationRecord.transaction do
      ApplicationRecord.connection.execute("SET LOCAL lock_timeout = '2s'")
      ApplicationRecord.connection.execute("SET LOCAL statement_timeout = '30s'")
      ApplicationRecord.connection.select_value("SELECT gallery_video_reconcile_batch(#{size})")
    end
    puts "Reconciled #{result} pairs; reconcile_complete=#{GalleryVideoProjectionState.find(1).reconcile_complete}; readiness unchanged."
  end

  desc 'Run bounded batches in one process (phase, size, max_batches, pause_ms; commits each batch)'
  task :run, [:phase, :size, :max_batches, :pause_ms] => :environment do |_task, args|
    phase = args[:phase].to_s
    raise ArgumentError, 'phase must be backfill or reconcile' unless %w(backfill reconcile).include?(phase)

    size = Integer(args[:size] || 200)
    max_batches = Integer(args[:max_batches] || 1000)
    pause_ms = Integer(args[:pause_ms] || 10)
    raise ArgumentError, 'size outside 1..1000' unless (1..1000).cover?(size)
    raise ArgumentError, 'max_batches outside 1..10000' unless (1..10000).cover?(max_batches)
    raise ArgumentError, 'pause_ms outside 0..10000' unless (0..10000).cover?(pause_ms)

    processed = 0
    complete = false
    batches = 0
    max_batches.times do
      processed += ApplicationRecord.transaction do
        ApplicationRecord.connection.execute("SET LOCAL lock_timeout = '2s'")
        ApplicationRecord.connection.execute("SET LOCAL statement_timeout = '30s'")
        ApplicationRecord.connection.select_value("SELECT gallery_video_#{phase}_batch(#{size})")
      end
      batches += 1
      complete = GalleryVideoProjectionState.find(1).public_send("#{phase}_complete")
      break if complete

      sleep(pause_ms / 1000.0) if pause_ms.positive?
    end
    puts "#{phase}: #{processed} pairs, #{batches} committed batches, complete=#{complete}; readiness unchanged."
  end

  desc 'Reset backfill and reconciliation cursors (requires readiness off; drain reads first)'
  task reset: :environment do
    ApplicationRecord.connection.execute('SELECT gallery_video_reset()')
    puts 'Gallery projection cursors reset; readiness unchanged.'
  end

  desc 'Validate projection completeness and enable opt-in candidate retrieval (explicit maintenance operation)'
  task enable: :environment do
    ApplicationRecord.connection.execute('SELECT gallery_video_set_ready(true)')
    puts 'Gallery projection validated and enabled.'
  end

  desc 'Disable candidate retrieval; use original account gallery query'
  task disable: :environment do
    ApplicationRecord.connection.execute('SELECT gallery_video_set_ready(false)')
    puts 'Gallery projection disabled; drain in-flight reads before stopping synchronization.'
  end
end
