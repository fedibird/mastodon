# frozen_string_literal: true

# Resolves a locally known remote resource without searching unindexed status URLs.
#
# The ActivityPub id (stored as uri) is the resource identity. A remote
# object's human-facing url is only a claimed representation, not an identity:
# aggregators can legitimately set it to an article on somebody else's site.
class ActivityPub::KnownResourceResolver
  MASTODON_STATUS_URL_RE = %r{\A/@(?<username>#{Account::USERNAME_RE})/(?:statuses/)?(?<status_id>[0-9a-zA-Z]+)\z}.freeze

  # Only for remote URLs. Local routes and shared-cache hits are handled
  # before this point. Never query statuses.url or accept it as an identity.
  def self.statuses_for(urls)
    return {} if urls.empty?

    aliases = urls.index_with { |url| new(url).mastodon_status_uri if url.match?(%r{/@[^/]+/}) }
    records = Status.where(uri: (urls + aliases.values.compact).uniq).preload(account: :moved_to_account).index_by(&:uri)
    urls.index_with do |url|
      candidate = records[aliases[url]]
      records[url] || (candidate if candidate&.url == url)
    end
  end

  def self.accounts_for(urls)
    return {} if urls.empty?

    # Both columns are indexed, but neither is unique. A repeated profile
    # URL must not turn one page into an unbounded load of full accounts.
    limit = urls.size * 2
    matches = Account.where(uri: urls).or(Account.where(url: urls)).limit(limit + 1).to_a
    return separate_accounts_for(urls) if matches.size > limit

    exact = matches.group_by(&:uri)
    profiles = matches.group_by(&:url)
    result = {}
    urls.each do |url|
      canonical = exact[url]
      # Omit ambiguous actor IDs so the caller can use its single lookup.
      next if canonical&.many?

      result[url] = canonical&.first || unique_profile(url, profiles[url])
    end

    records = result.values.compact.uniq
    ActiveRecord::Associations::Preloader.new(records: records, associations: :moved_to_account).call if records.any?
    result
  end

  def self.unique_profile(url, candidates)
    candidates.first if candidates&.one? && new(url).profile_matches?(candidates.first)
  end

  def self.separate_accounts_for(urls)
    # The URI index for accounts isn't unique. Leave ambiguous URI matches
    # to the single lookup rather than changing which record is returned.
    exact = Account.where(uri: urls).preload(:moved_to_account).group_by(&:uri)
    missing = urls - exact.keys
    ids = Account.where(url: missing).group(:url).having('COUNT(*) = 1').select('MIN(accounts.id)')
    profiles = Account.where(id: ids).preload(:moved_to_account).index_by(&:url) unless missing.empty?

    result = missing.index_with do |url|
      account = profiles[url]
      account if account && new(url).profile_matches?(account)
    end
    exact.each { |url, matches| result[url] = matches.first if matches.one? }
    result
  end

  private_class_method :unique_profile, :separate_accounts_for

  def initialize(url)
    @url = url
  end

  def status
    return if @url.blank?

    # The unique uri index always takes precedence over any URL alias.
    status = Status.find_by(uri: @url)
    return status unless status.nil?

    uri = mastodon_status_uri
    return if uri.nil?

    # The uri index finds at most one row; url is only checked on that row.
    Status.find_by(uri: uri, url: @url)
  end

  def account
    return if @url.blank?

    account = Account.find_by(uri: @url)
    return account unless account.nil?

    return if web_url(@url).nil?

    # accounts.url has an index, unlike the status URL index we intend to
    # retire. Refuse ambiguous aliases and third-party URLs.
    candidates = Account.where(url: @url).limit(2).to_a
    return unless candidates.one?

    account = candidates.first
    account if profile_matches?(account)
  end

  def profile_matches?(account)
    same_origin?(@url, account.uri)
  end

  def mastodon_status_uri
    parsed = web_url(@url)
    return if parsed.nil? || parsed.query.present? || parsed.fragment.present?

    match = MASTODON_STATUS_URL_RE.match(parsed.path.to_s)
    return if match.nil?

    parsed.path = "/users/#{match[:username]}/statuses/#{match[:status_id]}"
    parsed.to_s
  end

  private

  def same_origin?(first_url, second_url)
    first  = web_url(first_url)
    second = web_url(second_url)
    return false if first.nil? || second.nil?

    first.scheme.casecmp(second.scheme).zero? &&
      first.normalized_host == second.normalized_host &&
      effective_port(first) == effective_port(second)
  rescue ArgumentError, Addressable::URI::InvalidURIError, IDN::Idna::IdnaError
    false
  end

  def effective_port(uri)
    uri.port || (uri.scheme.casecmp('https').zero? ? 443 : 80)
  end

  def web_url(url)
    parsed = Addressable::URI.parse(url)
    return unless %w(http https).include?(parsed.scheme&.downcase) && parsed.host.present? && parsed.userinfo.blank?

    parsed
  rescue ArgumentError, Addressable::URI::InvalidURIError, IDN::Idna::IdnaError
    nil
  end
end
