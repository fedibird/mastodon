# frozen_string_literal: true

# Two ordered candidate sources. Neither the sidecar nor the adaptive probe
# grants access; every returned id satisfies the live account feed scope and
# exact media predicate in the same statement snapshot.
class AccountGalleryPage
  PROBE_SIZE = 256

  def self.valid_page?(page)
    [:min_id, :max_id, :since_id].all? do |key|
      value = page[key]
      value.blank? || (value.to_s.match?(/\A(?:0|[1-9][0-9]*)\z/) && value.to_i <= 9_223_372_036_854_775_807)
    end
  end

  def initialize(account_id:, scope:, media_scope:, limit:, page:, owner:, adaptive:)
    @account_id = Integer(account_id)
    @scope = scope.except(:includes, :preload, :eager_load).unscope(:order, :limit, :offset).where(statuses: { account_id: @account_id })
    @media_scope = media_scope
    @limit = Integer(limit)
    @min_id = Integer(page[:min_id].to_s, 10) if page[:min_id].present?
    @max_id = Integer(page[:max_id].to_s, 10) if page[:max_id].present?
    @lower_id = @min_id || (Integer(page[:since_id].to_s, 10) if page[:since_id].present?)
    @owner = owner
    @adaptive = adaptive
  end

  def records
    return [] if @limit.zero?

    rows = Status.find_by_sql(to_sql)
    # A NULL composite is an internal sentinel, never cached or rendered.
    # Marker may have changed since the controller's cheap precheck.
    return nil if rows.any? { |row| row.id.nil? }

    @min_id ? rows.reverse : rows
  end

  def to_sql
    query = if @adaptive
              adaptive_sql
            else
              "WITH matched_ids AS MATERIALIZED (#{candidate_page_sql})"
            end
    <<~SQL.squish
      #{query}, readiness AS MATERIALIZED (
        SELECT EXISTS (SELECT 1 FROM gallery_video_projection_states WHERE id = 1 AND ready AND backfill_complete AND reconcile_complete) AS ready
      )
      SELECT (gallery_row).* FROM (
        SELECT statuses AS gallery_row FROM matched_ids INNER JOIN statuses ON statuses.id = matched_ids.id WHERE (SELECT ready FROM readiness)
        UNION ALL SELECT NULL::statuses AS gallery_row WHERE NOT (SELECT ready FROM readiness)
      ) result ORDER BY (gallery_row).id #{direction}
    SQL
  end

  private

  def direction
    @min_id ? 'ASC' : 'DESC'
  end

  def bounds(column)
    clauses = []
    clauses << "#{column} > #{@lower_id}" if @lower_id
    clauses << "#{column} < #{@max_id}" if @max_id
    clauses.empty? ? '' : " AND #{clauses.join(' AND ')}"
  end

  def candidate_tables
    %w(media_attachments gallery_video_candidates)
  end

  def candidate_ids_sql(table, distinct: true, limit: nil)
    <<~SQL.squish
      SELECT #{'DISTINCT' if distinct} status_id FROM #{table}
      WHERE account_id = #{@account_id} AND status_id IS NOT NULL#{bounds('status_id')}
      ORDER BY status_id #{direction} #{"LIMIT #{limit}" if limit}
    SQL
  end

  def permitted_scope
    @scope.where("TRUE#{bounds('statuses.id')}")
  end

  def point_sql(candidate_alias)
    # The lateral OFFSET 0 keeps the point lookup correlated. LIMIT 1 is
    # applied only after the real permission and media conditions, not to the
    # candidate stream. Recheck live source (including stale sidecar rows).
    permitted_scope.merge(@media_scope)
                   .where("statuses.id = #{candidate_alias}.status_id")
                   .reselect(Status.arel_table[:id]).reorder(nil).limit(1).offset(0).to_sql
  end

  def candidate_branch(table)
    <<~SQL.squish
      SELECT c.status_id AS id FROM (#{candidate_ids_sql(table)}) c
      INNER JOIN LATERAL (#{point_sql('c')}) permitted ON TRUE
      ORDER BY c.status_id #{direction} LIMIT #{@limit}
    SQL
  end

  def candidate_page_sql
    "#{candidate_tables.map { |table| "(#{candidate_branch(table)})" }.join(' UNION ')} ORDER BY id #{direction} LIMIT #{@limit}"
  end

  def permission_probe_sql
    scope = permitted_scope.reselect(Status.arel_table[:id]).distinct.reorder(Arel.sql("statuses.id #{direction}"))
    n = PROBE_SIZE + 1
    if @owner
      active = scope.where(expired_at: nil).limit(n).to_sql
      expired = scope.where.not(expired_at: nil).limit(n).to_sql
      "(#{active}) UNION ALL (#{expired}) ORDER BY id #{direction} LIMIT #{n}"
    else
      scope.limit(n).to_sql
    end
  end

  def adaptive_sql
    n = PROBE_SIZE + 1
    probes = candidate_tables.map { |table| "(#{candidate_ids_sql(table, distinct: false, limit: n)})" }.join(' UNION ALL ')
    <<~SQL.squish
      WITH candidate_probe AS MATERIALIZED (SELECT count(*) > #{PROBE_SIZE} AS many FROM (#{probes}) c),
      permitted_ids AS MATERIALIZED (
        SELECT id AS status_id FROM (#{permission_probe_sql}) p WHERE (SELECT many FROM candidate_probe)
      ), small AS MATERIALIZED (SELECT (SELECT many FROM candidate_probe) AND count(*) <= #{PROBE_SIZE} AS yes FROM permitted_ids),
      matched_ids AS MATERIALIZED (
        SELECT id FROM (
          (SELECT p.status_id AS id FROM permitted_ids p INNER JOIN LATERAL (#{point_sql('p')}) allowed ON TRUE
            WHERE (SELECT yes FROM small) ORDER BY p.status_id #{direction} LIMIT #{@limit})
          UNION ALL
          (SELECT id FROM (#{candidate_page_sql}) c WHERE NOT (SELECT yes FROM small))
        ) matches ORDER BY id #{direction} LIMIT #{@limit}
      )
    SQL
  end
end
