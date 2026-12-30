# frozen_string_literal: true

class PublicFeed::AnonymousPageCache
  TTL = 5.seconds
  PUBLIC_SETTINGS = %w(show_application noindex hide_network hide_statuses_count hide_followers_count hide_following_count enable_reaction).freeze

  def initialize(feed, base_url, script_name, format, limit, tag: nil)
    @feed = feed
    @key = ['anonymous-public-page-v2', base_url, script_name, format, I18n.locale, limit]
    @tag = tag
    @key += ['tag', tag.id] if tag
    @deadline = Time.current + TTL
  end

  def read
    page = Rails.cache.read(@key)
    return unless page && page.fetch(:deadline) > Time.current
    return if @tag && !still_tagged?(page.fetch(:ids))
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
    versions = records.to_h do |status|
      poll = status.preloadable_poll
      [status.id, [status.updated_at, status.account.updated_at, poll&.id, poll&.expires_at, poll&.hide_totals]]
    end
    profiles = profile_state(local_ids)
    return if records.any? { |s| s.account.local? && profiles.key?(s.account_id.to_s) != s.account.user.present? }

    @page = { ids: statuses.map(&:id), versions: versions, deadline: @deadline, local_ids: local_ids, profiles: profiles }
  end

  def write(body)
    return unless @page && profiles_match_body?(body, @page[:profiles])

    remaining = @deadline - Time.current
    Rails.cache.write(@key, @page.merge(body: body), expires_in: remaining) if remaining.positive?
  end

  private

  # Only top-level rows must carry this tag. Validate the public state of
  # embedded quotes separately, including those with unrelated tags.
  def still_tagged?(ids)
    TagFeed.new(@tag, nil).relation.where(statuses: { id: ids }).reorder(nil).pluck('statuses.id').sort == ids.sort
  end

  def cacheable?(status)
    return false if status.reblog_of_id || status.expires? || status.expired? || !status.public_visibility? || status.account.moved?

    closes = status.preloadable_poll&.expires_at
    closes.nil? || closes > @deadline || closes < Time.current
  end

  # Only local authors have separate user settings. A visibility preference
  # can change without touching either the account or the user timestamp.
  def profile_state(account_ids)
    return {} if account_ids.empty?

    # A nil role is Everyone (UserRole.everyone). Do not create that role
    # while probing a cached response.
    users = User.where(account_id: account_ids)
                .joins('LEFT JOIN user_roles ON user_roles.id = COALESCE(users.role_id, -99)')
                .pluck('users.id', 'users.account_id', 'user_roles.id', 'user_roles.highlighted', 'user_roles.name', 'user_roles.color')
    settings = Setting.unscoped.where(thing_type: 'User', thing_id: users.map(&:first), var: PUBLIC_SETTINGS)
                      .or(Setting.unscoped.where(thing_type: nil, thing_id: nil, var: 'noindex'))
                      .group_by(&:thing_id)
    defaults = PUBLIC_SETTINGS.index_with { |key| Setting.default_settings[key] }
    defaults['noindex'] = settings[nil].first.value if settings[nil]

    users.to_h do |id, account_id, role, highlighted, name, color|
      flags = defaults.merge(Array(settings[id]).to_h { |row| [row.var, row.value] })
      roles = highlighted ? [{ 'id' => role.to_s, 'name' => name, 'color' => color }] : []
      [account_id.to_s, [flags, roles]]
    end
  end

  # The serializer can see a preloaded User or a setting still in the
  # legacy cache. Never publish that projection under a newer DB snapshot.
  def profiles_match_body?(body, profiles)
    return true if profiles.empty?

    JSON.parse(body).all? do |post|
      [post, post['quote']].compact.all? do |row|
        account = row.fetch('account')
        flags, roles = profiles[account.fetch('id')]
        next true unless flags
        next false if !flags['show_application'] && row['application'].present?
        next false unless account['roles'] == roles && account['noindex'] == flags['noindex']
        next false unless %w(followers_count following_count statuses_count).all? { |key| !flags["hide_#{key}"] || account[key] == 0 }

        flags.except('show_application').all? { |key, value| account.fetch('other_settings')[key] == value }
      end
    end
  end

  # Recheck all embedded posts, including quotes, in one bounded query. A
  # quote outside the public feed is a conservative miss, not a filter on
  # what the normal serializer may return.
  def current_versions(ids)
    @feed.relation.where(statuses: { id: ids }, accounts: { moved_to_account_id: nil })
         .where.missing(:status_expire).left_joins(:preloadable_poll).reorder(nil)
         .pluck('statuses.id', 'statuses.updated_at', 'accounts.updated_at', 'polls.id', 'polls.expires_at', 'polls.hide_totals')
         .to_h { |id, *version| [id, version] }
  end
end
