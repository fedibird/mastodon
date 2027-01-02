# frozen_string_literal: true

# Walk one account's IDs in keyset windows. One statement keeps
# the entire page on the same snapshot, even when a card arrives mid-request.
class AccountGalleryPage
  WINDOW_SIZE = 1024

  def initialize(account_id:, scope:, viewer:, limit:, page:, tagged: false)
    @account_id = Integer(account_id)
    @scope = scope.except(:includes, :preload, :eager_load).unscope(:order, :limit, :offset).where(statuses: { account_id: @account_id })
    @owner = viewer&.id == @account_id
    @anonymous = viewer.nil?
    @tagged = tagged
    @limit = Integer(limit)
    @page = page
    @ascending = page[:min_id].present?
  end

  def records
    return [] if @limit.zero? || @scope.null_relation?

    rows = Status.find_by_sql(to_sql)
    @ascending ? rows.reverse : rows
  end

  # First try just one page. Later windows amortize the cost of sparse
  # histories. A short window is exhausted even if it contained no media.
  # The all-quote EXISTS check skips unnecessary card fetches; permitted_sql
  # still checks quotes individually for mixed windows. Keep the lookups
  # correlated to the current array to avoid hashing the entire card table.
  def to_sql
    <<~SQL.squish
      WITH RECURSIVE gallery(cursor_id, total, hits, done) AS (
        VALUES (NULL::bigint, 0, ARRAY[]::bigint[], false)
        UNION ALL
        SELECT batch.edge, g.total + cardinality(media.ids), media.ids, cardinality(batch.ids) < #{window_size}
        FROM gallery g
        CROSS JOIN LATERAL (
          SELECT #{edge}(id) AS edge, array_agg(id) AS ids
          FROM (SELECT id FROM (#{window_sql}) ordered_ids ORDER BY id #{direction} LIMIT #{window_size}) account_window
        ) batch
        CROSS JOIN LATERAL (
          SELECT ARRAY(
            SELECT status_id FROM media_attachments
            WHERE account_id = #{@account_id} AND status_id = ANY(batch.ids)
          ) AS attached, ARRAY(
            WITH links AS (
              SELECT status_id, preview_card_id FROM preview_cards_statuses
              WHERE status_id = ANY(batch.ids)
            )
            SELECT status_id FROM links
            WHERE EXISTS (
              SELECT 1 FROM statuses
              WHERE id = ANY(ARRAY(SELECT status_id FROM links)) AND quote_id IS NULL
            ) AND preview_card_id IN (
              SELECT id FROM preview_cards
              WHERE id = ANY(ARRAY(SELECT preview_card_id FROM links)) AND #{AccountStatusesFeed.video_card_condition}
              OFFSET 0
            )
          ) AS videos OFFSET 0
        ) sources
        CROSS JOIN LATERAL (
          SELECT ARRAY(#{permitted_sql}) AS ids OFFSET 0
        ) media
        WHERE NOT g.done AND g.total < #{@limit} AND batch.edge IS NOT NULL
      ), matched AS (
        SELECT unnest(hits) AS id FROM gallery ORDER BY id #{direction} LIMIT #{@limit}
      )
      SELECT statuses.* FROM matched INNER JOIN statuses ON statuses.id = matched.id
      ORDER BY statuses.id #{direction}
    SQL
  end

  private

  def direction
    @ascending ? 'ASC' : 'DESC'
  end

  def edge
    @ascending ? 'max' : 'min'
  end

  # Neither source confers access. Filter before counting hits and limit
  # unique posts, never attachments or card associations.
  def permitted_sql
    @scope.where('statuses.id = ANY(sources.attached || sources.videos)')
          .where('statuses.quote_id IS NULL OR statuses.id = ANY(sources.attached)')
          .reselect(Status.arel_table[:id]).distinct
          .reorder(id: @ascending ? :asc : :desc).limit(@limit).to_sql
  end

  def window_size
    "CASE WHEN g.cursor_id IS NULL THEN #{@limit} ELSE #{WINDOW_SIZE} END"
  end

  # Use the covering account index for anonymous and owner scans.
  # A signed-in visitor may see mentions and private posts. Use the actual
  # feed for those IDs and for tags, then recheck all hits in permitted_sql.
  def window_sql
    # The owner can see expired posts too. Merge the two disjoint ordered
    # ranges before selecting the window; neither range may skip the other.
    account = if @tagged || (!@owner && !@anonymous)
                @scope
              else
                Status.include_expired.where(account_id: @account_id)
              end
    account = account.where(visibility: [:public, :unlisted]) if @anonymous
    active = range_sql(account.where(expired_at: nil))
    return active unless @owner

    expired = range_sql(account.where.not(expired_at: nil))
    "(#{active}) UNION ALL (#{expired}) ORDER BY id #{direction}"
  end

  def range_sql(scope)
    # The inclusive bound can use the account/id index even for the seed.
    # Exclude the previous edge separately so no bigint arithmetic is needed.
    bound = @ascending ? '>= COALESCE(g.cursor_id, -9223372036854775808)' : '<= COALESCE(g.cursor_id, 9223372036854775807)'
    scope = scope.where("statuses.id #{bound} AND statuses.id IS DISTINCT FROM g.cursor_id")
                 .reselect(Status.arel_table[:id])
    if @ascending
      scope.paginate_by_min_id(WINDOW_SIZE, @page[:min_id], @page[:max_id]).to_sql
    else
      scope.paginate_by_max_id(WINDOW_SIZE, @page[:max_id], @page[:since_id]).to_sql
    end
  end
end
