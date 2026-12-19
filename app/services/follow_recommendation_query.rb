# frozen_string_literal: true

class FollowRecommendationQuery
  # Equivalent to account_summaries_v02 and follow_recommendations_v03.
  # Apply account-level exclusions after computing both thresholds so we
  # only read the last 20 original posts for potential recommendations.
  # Bound the stats scan by the same post ID before looking up authors.
  # Keep negative corrections and reactions on older posts within the window.
  # Materialize the two contributions independently of the final grouping
  # so a Merge Append need not keep both sets of workers waiting on readers.
  ELIGIBLE_SQL = <<~SQL.freeze
    WITH contributions AS MATERIALIZED (
      SELECT f.target_account_id AS account_id,
             count(f.id) / (1.0 + count(f.id)) AS points, 'most_followed' AS reason
      FROM follows f JOIN users u ON u.account_id = f.account_id
      WHERE u.current_sign_in_at >= now() - interval '30 days'
      GROUP BY f.target_account_id HAVING count(f.id) >= 5
      UNION ALL
      SELECT s.account_id, sum(t.reblogs_count + t.favourites_count + t.emoji_reactions_count) /
             (1.0 + sum(t.reblogs_count + t.favourites_count + t.emoji_reactions_count)), 'most_interactions'
      FROM status_stats t JOIN statuses s ON s.id = t.status_id
      WHERE (t.reblogs_count <> 0 OR t.favourites_count <> 0 OR t.emoji_reactions_count <> 0)
        AND t.status_id >= ((date_part('epoch', now() - interval '30 days') * 1000)::bigint << 16)
      GROUP BY s.account_id HAVING sum(t.reblogs_count + t.favourites_count + t.emoji_reactions_count) >= 5
    ), scores AS MATERIALIZED (
      SELECT account_id, sum(points) AS rank, array_agg(reason) AS reason
      FROM contributions
      GROUP BY account_id
    ), eligible AS MATERIALIZED (
      SELECT scores.* FROM scores JOIN accounts a ON a.id = scores.account_id
      WHERE a.suspended_at IS NULL AND a.silenced_at IS NULL AND a.moved_to_account_id IS NULL
        AND a.discoverable AND NOT a.locked
        AND NOT EXISTS (SELECT FROM follow_recommendation_suppressions x WHERE x.account_id = a.id)
    )
  SQL

  SUMMARY_SQL = <<~SQL.freeze
    CROSS JOIN LATERAL (
      SELECT mode() WITHIN GROUP (ORDER BY recent.language) AS language
      FROM (
        SELECT language, sensitive FROM statuses
        WHERE account_id = e.account_id AND deleted_at IS NULL AND reblog_of_id IS NULL
        ORDER BY id DESC LIMIT 20
      ) recent
      HAVING mode() WITHIN GROUP (ORDER BY recent.sensitive) = false
    ) summary
  SQL

  SQL = <<~SQL.freeze
    #{ELIGIBLE_SQL}
    SELECT e.account_id, e.rank, e.reason, summary.language
    FROM eligible e
    #{SUMMARY_SQL}
    ORDER BY e.rank DESC
  SQL

  CANDIDATES_SQL = "#{ELIGIBLE_SQL} SELECT * FROM eligible ORDER BY rank DESC".freeze
  PARALLEL_THRESHOLD = 1_000

  def self.call
    FollowRecommendation.connection_pool.with_connection do |connection|
      # A caller's transaction may contain uncommitted changes.
      next connection.select_all(SQL, name).to_a if connection.transaction_open?

      new(connection).call
    end
  end

  def initialize(connection)
    @connection = connection
  end

  def call
    @connection.transaction(isolation: :repeatable_read) do
      @connection.execute("SET LOCAL work_mem = '32MB'")
      @connection.execute('SET LOCAL jit = off')
      filter(@connection.select_all(CANDIDATES_SQL, self.class.name).to_a)
    end
  ensure
    # Release our backend before joining a reader still waiting on PgBouncer.
    ActiveSupport::Dependencies.interlock.permit_concurrent_loads { @helper&.join }
  end

  private

  def filter(candidates)
    return [] if candidates.empty?

    ids = candidates.map { |row| row.fetch('account_id') }
    languages = if ids.size < PARALLEL_THRESHOLD
                  summaries(@connection, ids)
                else
                  parallel_summaries(ids)
                end

    candidates.filter_map do |row|
      id = row.fetch('account_id')
      row.merge('language' => languages[id]) if languages.key?(id)
    end
  end

  # Checking out a client does not guarantee a server slot in transaction
  # pooling. Only delegate after the reader has pinned its own backend.
  def parallel_summaries(ids)
    snapshot = @connection.select_value('SELECT pg_export_snapshot()')
    ready = Queue.new
    proceed = Queue.new
    left, right = ids.each_slice((ids.size + 1) / 2).to_a
    @helper = Thread.new do
      Thread.current.report_on_exception = false
      Rails.application.executor.wrap { read_snapshot(snapshot, right, ready, proceed) }
    ensure
      ready.close
    end

    available = ActiveSupport::Dependencies.interlock.permit_concurrent_loads { ready.pop(timeout: 2) }
    unless available
      proceed.close
      return summaries(@connection, ids)
    end

    proceed << true
    first = summaries(@connection, left)
    second = ActiveSupport::Dependencies.interlock.permit_concurrent_loads { @helper.value }
    first.merge!(second)
  ensure
    proceed&.close
  end

  def read_snapshot(snapshot, ids, ready, proceed)
    pool = FollowRecommendation.connection_pool
    delegated = false
    connection = pool.checkout(0)
    connection.transaction(isolation: :repeatable_read) do
      connection.execute('SET TRANSACTION READ ONLY')
      ready << true
      next unless proceed.pop

      delegated = true
      connection.execute("SET TRANSACTION SNAPSHOT #{connection.quote(snapshot)}")
      connection.execute('SET LOCAL jit = off')
      summaries(connection, ids)
    end
  rescue ActiveRecord::ConnectionNotEstablished, ActiveRecord::StatementInvalid, ActiveRecord::ConnectionTimeoutError
    raise if delegated
  ensure
    pool.checkin(connection) if connection
  end

  def summaries(connection, ids)
    sql = <<~SQL
      SELECT e.account_id, summary.language
      FROM unnest($1::bigint[]) AS e(account_id)
      #{SUMMARY_SQL}
    SQL
    bind = ActiveRecord::Relation::QueryAttribute.new('account_ids', "{#{ids.join(',')}}", ActiveRecord::Type::String.new)
    connection.select_rows(sql, self.class.name, [bind]).to_h
  end
end
