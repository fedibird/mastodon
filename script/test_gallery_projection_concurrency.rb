# frozen_string_literal: true

# Run only against a fresh, disposable schema-loaded test database. This
# uses raw SQL (as old Web/Sidekiq writers would) on two independent sessions.
require 'pg'
require 'timeout'

abort 'Set GALLERY_TEST_DSN for a disposable database ending _test' unless ENV['GALLERY_TEST_DSN']
open_connection = -> do
  connection = PG.connect(ENV.fetch('GALLERY_TEST_DSN'))
  db = connection.exec('SELECT current_database()').getvalue(0, 0)
  abort 'Refusing a non-test database' unless db.match?(/\Agallery_[a-z0-9_]+_test\z/)
  connection.exec("SET statement_timeout='10s'; SET lock_timeout='8s'")
  connection
end
main = open_connection.call
abort 'Refusing a nonempty test database' unless main.exec('SELECT (SELECT count(*) FROM statuses) + (SELECT count(*) FROM accounts)').getvalue(0, 0) == '0'
main.exec("INSERT INTO accounts(id,username,uri,created_at,updated_at) VALUES (101,'gallery-a','https://example.invalid/a',now(),now()),(102,'gallery-b','https://example.invalid/b',now(),now())")

status_sql = ->(id, owner = 101) { "INSERT INTO statuses(id,account_id,text,local,created_at,updated_at) VALUES (#{id},#{owner},'synthetic',true,now(),now())" }
card_sql = ->(id, type = 2) { "INSERT INTO preview_cards(id,url,type,created_at,updated_at) VALUES (#{id},'https://example.invalid/video/#{id}',#{type},now(),now())" }
assoc_sql = ->(sid, cid) { "INSERT INTO preview_cards_statuses(status_id,preview_card_id) VALUES (#{sid},#{cid})" }

check = ->(label) do
  mismatch = main.exec(<<~SQL).getvalue(0, 0)
    WITH expected AS (
      SELECT DISTINCT pcs.status_id, pcs.preview_card_id, s.account_id FROM preview_cards_statuses pcs
      JOIN preview_cards pc ON pc.id=pcs.preview_card_id JOIN statuses s ON s.id=pcs.status_id
      WHERE pc.type=2 AND pc.url ~* '^https://[^/?#@]+([/?#]|$)' AND s.quote_id IS NULL
    ), actual AS (SELECT status_id,preview_card_id,account_id FROM gallery_video_candidates)
    SELECT count(*) FROM ((SELECT * FROM expected EXCEPT SELECT * FROM actual) UNION ALL
                          (SELECT * FROM actual EXCEPT SELECT * FROM expected)) diff
  SQL
  raise "#{label}: mismatch #{mismatch}" unless mismatch == '0'
  puts "PASS #{label}"
end

overlap = ->(label, first, second, verify = true) do
  a = open_connection.call
  b = open_connection.call
  a.exec('BEGIN')
  b.exec('BEGIN')
  a.exec(first)
  worker = Thread.new { b.exec(second); b.exec('COMMIT') }
  begin
    Timeout.timeout(5) do
      loop do
        raise "#{label}: second writer did not wait" unless worker.alive?
        break if main.exec_params('SELECT cardinality(pg_blocking_pids($1)) > 0', [b.backend_pid]).getvalue(0, 0) == 't'
        sleep 0.01
      end
    end
    a.exec('COMMIT')
    worker.value
    verify ? check.call(label) : puts("PASS #{label} (parity checked after rebuild)")
  ensure
    a.close unless a.finished?
    worker.join(10)
    b.close unless b.finished?
  end
end

# Duplicate rows have separate ctids; deleting one must not lose the other.
main.exec(status_sql.call(1001)); main.exec(card_sql.call(2001)); 2.times { main.exec(assoc_sql.call(1001, 2001)) }
ctids = main.exec('SELECT ctid FROM preview_cards_statuses WHERE status_id=1001').column_values(0)
overlap.call('concurrent duplicate removal', "DELETE FROM preview_cards_statuses WHERE ctid='#{ctids.first}'", "DELETE FROM preview_cards_statuses WHERE ctid='#{ctids.last}'")

main.exec(status_sql.call(1002)); main.exec(card_sql.call(2002)); main.exec(assoc_sql.call(1002, 2002))
overlap.call('owner transfer vs card deletion', 'UPDATE statuses SET account_id=102 WHERE id=1002', 'DELETE FROM preview_cards WHERE id=2002')
main.exec(card_sql.call(2002));
overlap.call('card deletion vs owner transfer', 'DELETE FROM preview_cards WHERE id=2002', 'UPDATE statuses SET account_id=101 WHERE id=1002')

main.exec(status_sql.call(1003)); main.exec(card_sql.call(2003, 0))
overlap.call('card promotion vs late association', 'UPDATE preview_cards SET type=2 WHERE id=2003', assoc_sql.call(1003, 2003))
main.exec('UPDATE preview_cards SET type=0 WHERE id=2003'); main.exec(status_sql.call(1004))
overlap.call('association on link vs promotion', assoc_sql.call(1004, 2003), 'UPDATE preview_cards SET type=2 WHERE id=2003')

main.exec(card_sql.call(2004))
overlap.call('orphan association vs status creation', assoc_sql.call(1005, 2004), status_sql.call(1005))
overlap.call('status creation vs orphan association', status_sql.call(1006), assoc_sql.call(1006, 2004))
overlap.call('orphan association vs card creation', assoc_sql.call(1005, 2005), card_sql.call(2005))
overlap.call('card creation vs orphan association', card_sql.call(2006), assoc_sql.call(1005, 2006))

# Both parents originally missing, existing orphan then concurrent parent repair.
main.exec(assoc_sql.call(1007, 2007))
overlap.call('card and status repaired together', status_sql.call(1007), card_sql.call(2007))

# Rebuild/late mutation while a batch holds card + status locks.
main.exec('SELECT gallery_video_reset()')
main.exec('DELETE FROM gallery_video_candidates')
# First card with a remaining eligible association is 2003.
overlap.call('backfill vs shared card downgrade', 'SELECT gallery_video_backfill_batch(1)', 'UPDATE preview_cards SET type=0 WHERE id=2003', false)
# Intermediate rebuild is intentionally incomplete; final parity is mandatory.
100.times do
  main.exec('SELECT gallery_video_backfill_batch(2)')
  break if main.exec('SELECT backfill_complete FROM gallery_video_projection_states WHERE id=1').getvalue(0, 0) == 't'
end
100.times do
  main.exec('SELECT gallery_video_reconcile_batch(2)')
  break if main.exec('SELECT reconcile_complete FROM gallery_video_projection_states WHERE id=1').getvalue(0, 0) == 't'
end
check.call('final backfill/reconciliation parity')
main.exec('SELECT gallery_video_set_ready(true)')
raise 'not ready' unless main.exec('SELECT ready FROM gallery_video_projection_states WHERE id=1').getvalue(0, 0) == 't'
main.exec('SELECT gallery_video_set_ready(false)')
puts 'PASS readiness activation and deactivation'
main.close
