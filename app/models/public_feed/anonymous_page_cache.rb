# frozen_string_literal: true

class PublicFeed::AnonymousPageCache
  TTL = 5.seconds
  PUBLIC_SETTINGS = %w(show_application noindex hide_network hide_statuses_count hide_followers_count hide_following_count enable_reaction).freeze

  def initialize(feed, base_url, script_name, format, limit)
    @feed = feed
    @key = ['anonymous-public-page-v1', base_url, script_name, format, I18n.locale, limit]
    @deadline = Time.current + TTL
  end

  def read
    page = Rails.cache.read(@key)
    return unless page && page.fetch(:deadline) > Time.current
    return unless current_versions(page.fetch(:versions).keys) == page.fetch(:versions)
    return unless profile_state(page.fetch(:local_ids)) == page.fetch(:profiles)

    # Validation itself can block. Never extend the original deadline on hit.
    page if page.fetch(:deadline) > Time.current
  end

  # Capture settings before rendering, never label an old body with settings
  # that were changed while it was being serialized.
  def prepare(statuses)
    return if statuses.empty?

    records = (statuses + statuses.filter_map(&:quote)).uniq(&:id)
    return if records.any? { |status| !cacheable?(status) }

    local_ids = records.map(&:account).select(&:local?).map(&:id).uniq
    versions = records.to_h { |status| [status.id, [status.updated_at, status.account.updated_at]] }
    @page = { ids: statuses.map(&:id), versions: versions, deadline: @deadline, local_ids: local_ids, profiles: profile_state(local_ids) }
  end

  def write(body)
    return unless @page

    remaining = @deadline - Time.current
    Rails.cache.write(@key, @page.merge(body: body), expires_in: remaining) if remaining.positive?
  end

  private

  def cacheable?(status)
    return false if status.reblog_of_id || status.expires? || status.expired? || !status.public_visibility? || status.account.moved?

    closes = status.preloadable_poll&.expires_at
    closes.nil? || closes > @deadline || closes <= Time.current
  end

  # Only local authors have separate user settings. A visibility preference
  # can change without touching either the account or the user timestamp.
  def profile_state(account_ids)
    return if account_ids.empty?

    users = User.where(account_id: account_ids).left_joins(:role).order(:id)
                .pluck('users.id', 'users.account_id', 'users.role_id', 'user_roles.updated_at')
    settings = Setting.unscoped.where(thing_type: 'User', thing_id: users.map(&:first), var: PUBLIC_SETTINGS)
                      .or(Setting.unscoped.where(thing_type: nil, var: 'noindex'))
                      .order(:id).pluck(:id, :updated_at, :value)
    [users, settings]
  end

  # Recheck all embedded posts, including quotes, in one bounded query. A
  # quote outside the public feed is a conservative miss, not a filter on
  # what the normal serializer may return.
  def current_versions(ids)
    @feed.relation.where(statuses: { id: ids }, accounts: { moved_to_account_id: nil })
         .where.missing(:status_expire).reorder(nil)
         .pluck('statuses.id', 'statuses.updated_at', 'accounts.updated_at')
         .to_h { |id, updated, account_updated| [id, [updated, account_updated]] }
  end
end
