# frozen_string_literal: true

# Use only the disposable gallery_*_test database initialized by
# test_gallery_projection_concurrency.rb. Each sample rolls back its rows
# and any temporary trigger disablement. It does not measure production.
require 'pg'
require 'json'

connection = PG.connect(ENV.fetch('GALLERY_TEST_DSN'))
abort 'Not an isolated gallery test DB' unless connection.exec('SELECT current_database()').getvalue(0, 0).match?(/\Agallery_[a-z0-9_]+_test\z/)
abort 'Synthetic test account missing' unless connection.exec("SELECT count(*) FROM accounts WHERE id=101 AND username='gallery-a'").getvalue(0, 0) == '1'
connection.exec("SET statement_timeout='30s'; SET lock_timeout='2s'")
n = 200
status_insert = "INSERT INTO statuses(id,account_id,text,local,created_at,updated_at) SELECT 3000000+i,101,'synthetic benchmark',true,now(),now() FROM generate_series(1,#{n}) i"
card_insert = "INSERT INTO preview_cards(id,url,type,created_at,updated_at) VALUES (4000001,'https://example.invalid/write-bench',%d,now(),now())"
assoc_insert = "INSERT INTO preview_cards_statuses(status_id,preview_card_id) SELECT 3000000+i,4000001 FROM generate_series(1,#{n}) i"
cases = {
  statuses_insert: [[], status_insert],
  link_attach: [[status_insert, format(card_insert, 0)], assoc_insert],
  video_attach: [[status_insert, format(card_insert, 2)], assoc_insert],
  link_clear: [[status_insert, format(card_insert, 0), assoc_insert], 'DELETE FROM preview_cards_statuses WHERE preview_card_id=4000001'],
  shared_promotion: [[status_insert, format(card_insert, 0), assoc_insert], 'UPDATE preview_cards SET type=2 WHERE id=4000001'],
}.freeze

disable_sql = {
  'statuses' => %w(gallery_video_status_creating gallery_video_status_changed),
  'preview_cards' => %w(gallery_video_card_creating gallery_video_card_changed),
  'preview_cards_statuses' => %w(gallery_video_assoc_changed),
}.freeze

cases.each do |name, (setup, statement)|
  results = Hash.new { |h, k| h[k] = [] }
  6.times do |run|
    [false, true].rotate(run % 2).each do |enabled|
      connection.exec('BEGIN')
      begin
        setup.each { |sql| connection.exec(sql) }
        unless enabled
          disable_sql.each do |table, triggers|
            triggers.each { |trigger| connection.exec("ALTER TABLE #{table} DISABLE TRIGGER #{trigger}") }
          end
        end
        before_lsn = connection.exec('SELECT pg_current_wal_insert_lsn()').getvalue(0, 0)
        plan = JSON.parse(connection.exec("EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON) #{statement}").getvalue(0, 0)).first
        # The root EXPLAIN WAL counter can omit work issued by trigger SQL.
        # Use the isolated cluster's WAL delta (no other test workload running).
        wal = connection.exec_params('SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), $1::pg_lsn)', [before_lsn]).getvalue(0, 0).to_i
        results[enabled] << [plan.fetch('Execution Time'), wal] unless run.zero?
      ensure
        connection.exec('ROLLBACK')
      end
    end
  end
  results.each do |enabled, samples|
    median_ms = samples.map(&:first).sort.fetch(2)
    median_wal = samples.map(&:last).sort.fetch(2)
    puts "#{name} | #{enabled ? 'sync' : 'no sync'} | #{median_ms.round(3)} ms | #{median_wal} WAL bytes | n=#{n}"
  end
end
connection.close
