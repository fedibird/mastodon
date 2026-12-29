# frozen_string_literal: true

class PublicFeed::AnonymousPageCache
  TTL = 5.seconds

  def initialize(feed, base_url, script_name, format, limit)
    @feed = feed
    @key = ['anonymous-public-page-v1', base_url, script_name, format, I18n.locale, limit]
    @deadline = Time.current + TTL
  end

  def read
    page = Rails.cache.read(@key)
    return unless page && page.fetch(:deadline) > Time.current
    return unless current_versions(page.fetch(:versions).keys) == page.fetch(:versions)

    # Validation itself can block. Never extend the original deadline on hit.
    page if page.fetch(:deadline) > Time.current
  end

  def write(statuses, body)
    return if statuses.empty?

    records = (statuses + statuses.filter_map(&:quote)).uniq(&:id)
    return if records.any? { |status| status.reblog_of_id || status.expires? || status.expired? || !status.public_visibility? }

    versions = records.to_h { |status| [status.id, [status.updated_at, status.account.updated_at]] }
    page = { ids: statuses.map(&:id), versions: versions, body: body, deadline: @deadline }
    remaining = @deadline - Time.current
    Rails.cache.write(@key, page, expires_in: remaining) if remaining.positive?
  end

  private

  # Recheck all embedded posts, including quotes, in one bounded query. A
  # quote outside the public feed is a conservative miss, not a filter on
  # what the normal serializer may return.
  def current_versions(ids)
    @feed.relation.where(statuses: { id: ids }).where.missing(:status_expire).reorder(nil)
         .pluck('statuses.id', 'statuses.updated_at', 'accounts.updated_at')
         .to_h { |id, updated, account_updated| [id, [updated, account_updated]] }
  end
end
