# frozen_string_literal: true

require 'digest'

class PublicFeed::DomainPage
  class Unavailable < StandardError; end

  BUDGET_MS = 8_000
  PROBE_SIZE = 8_192
  MAX_PROBE_SIZE = 32_768
  AUTHOR_LIMIT = 12_000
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
    records = []
    size = PROBE_SIZE
    large = nil
    loop do
      # Bound the range by actual rows, not by snowflake arithmetic.
      set_remaining_timeout!
      ids = window(Status.unscoped, size).select(:id)
      low, high, count = Status.unscoped.from(ids, :statuses).pick(Arel.sql('MIN(id)'), Arel.sql('MAX(id)'), Arel.sql('COUNT(*)'))
      break if count.zero?

      append_records(scope, records, low..high)
      break if records.size == @limit || count < size

      advance(@ascending ? high : low)
      if size >= MAX_PROBE_SIZE
        large = large_domain? if large.nil?
        unless large
          refill_by_author(scope, records)
          break
        end
      end
      size = [size * 4, MAX_PROBE_SIZE].min
    end

    @ascending ? records.reverse : records
  end

  def large_domain?
    # A bounded index probe avoids counting or loading every author.
    set_remaining_timeout!
    Account.where(domain: @domain).offset(AUTHOR_LIMIT).exists?
  end

  def append_records(scope, records, candidates)
    set_remaining_timeout!
    order = @ascending ? Status.arel_table[:id].asc : Status.arel_table[:id].desc
    records.concat(scope.where(id: candidates).reorder(order).limit(@limit - records.size).to_a)
  end

  def advance(id)
    if @ascending
      @min_id = id
    else
      @max_id = id
    end
  end

  def refill_by_author(scope, records)
    size = BATCH_SIZE
    loop do
      ids = domain_ids(size)
      break if ids.empty?

      append_records(scope, records, ids)
      break if records.size == @limit || ids.size < size

      advance(ids.last)
      size = [size * 2, MAX_BATCH_SIZE].min
    end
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
