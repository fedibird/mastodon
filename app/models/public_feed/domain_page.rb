# frozen_string_literal: true

require 'digest'

class PublicFeed::DomainPage
  class Unavailable < StandardError; end

  BUDGET_MS = 8_000
  PROBE_SIZE = 512
  BATCH_SIZE = 128
  MAX_BATCH_SIZE = 1_024
  FILTERS = %i(local remote index only_media without_media without_bot with_replies with_reblogs).freeze

  def initialize(domain, account, options, limit, cursors = {})
    @domain = domain
    @account = account
    @options = options
    @limit = limit
    @max_id = cursors[:max_id]
    @since_id = cursors[:since_id]
    @min_id = cursors[:min_id]
    @ascending = @min_id.present?
  end

  def fetch
    started = clock
    @deadline = started + BUDGET_MS
    @batches = 0
    outcome = :error

    result = Status.transaction(requires_new: true) do
      Status.uncached do
        @connection = Status.connection
        previous = @connection.select_value("SELECT setting FROM pg_settings WHERE name = 'statement_timeout'").to_i
        @deadline = [@deadline, started + previous].min if previous.positive?
        set_remaining_timeout!
        acquire_lock!
        scope = yield
        records = scope.nil? || @limit.zero? ? [] : read_page(scope)
        @connection.execute("SET LOCAL statement_timeout = #{previous}")
        records
      end
    end
    outcome = :ok
    result
  rescue ActiveRecord::QueryCanceled
    outcome = :cancelled
    raise Unavailable
  rescue Unavailable => e
    outcome = e.message == 'busy' ? :busy : :timeout
    raise
  ensure
    Rails.logger.info("domain_page outcome=#{outcome} elapsed_ms=#{clock - started} batches=#{@batches}")
  end

  private

  def clock
    Process.clock_gettime(Process::CLOCK_MONOTONIC, :millisecond)
  end

  def set_remaining_timeout!
    remaining = @deadline - clock
    raise Unavailable, 'timeout' unless remaining.positive?

    @connection.execute("SET LOCAL statement_timeout = #{remaining}")
  end

  def acquire_lock!
    raise Unavailable, 'busy' unless @connection.select_value("SELECT pg_try_advisory_xact_lock(#{lock_id})")
  end

  def lock_id
    filters = FILTERS.map { |name| @options[name].present? }
    key = ['domain-page', @domain, @account&.id, filters, @limit, @max_id, @since_id, @min_id]
    Digest::SHA256.digest(key.to_json).unpack1('q>')
  end

  def window(relation, size)
    if @ascending
      relation.paginate_by_min_id(size, @min_id, @max_id)
    else
      relation.paginate_by_max_id(size, @max_id, @since_id)
    end
  end

  def read_page(scope)
    # Probe a fixed number of adjacent IDs first. Busy domains should not
    # need an index lookup per author to serve their newest page.
    set_remaining_timeout!
    ids = window(Status.unscoped, PROBE_SIZE).pluck(:id)
    size = PROBE_SIZE
    records = []

    loop do
      break if ids.empty?

      # Only the original viewer-scoped relation may return records.
      set_remaining_timeout!
      records.concat(scope.where(id: ids).reorder(@ascending ? Status.arel_table[:id].asc : Status.arel_table[:id].desc).limit(@limit - records.size).to_a)
      break if records.size == @limit || ids.size < size

      # Continue past the last *candidate*, even if every row was filtered.
      if @ascending
        @min_id = ids.last
      else
        @max_id = ids.last
      end
      size = @batches.zero? ? BATCH_SIZE : [size * 2, MAX_BATCH_SIZE].min
      ids = domain_ids(size)
    end

    @ascending ? records.reverse : records
  end

  def domain_ids(size)
    @batches += 1
    set_remaining_timeout!
    authors = Account.where(domain: @domain).without_suspended.without_silenced
    authors = authors.without_bots if @options[:without_bot]
    authors = authors.where.not(id: @account.excluded_from_timeline_account_ids) if @account

    # The global top N is contained in the union of each author's top N.
    # Keep the inner scan covered by index_statuses_20251001.
    posts = Status.with_public_visibility.where('statuses.account_id = accounts.id')
    per_author = window(posts, size).select(:id)
    authors.joins("CROSS JOIN LATERAL (#{per_author.to_sql}) AS candidate")
           .reorder(Arel.sql(@ascending ? 'candidate.id ASC' : 'candidate.id DESC'))
           .limit(size)
           .pluck(Arel.sql('candidate.id'))
  end
end
