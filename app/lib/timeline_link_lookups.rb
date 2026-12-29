# frozen_string_literal: true

# Hrefs in the original HTML are lookup hints only. Formatter still decides
# which links survive sanitization and which entity or redirect takes priority.
class TimelineLinkLookups < ActiveSupport::CurrentAttributes
  attribute :emojis_by_uri, :redirects_by_url, :entities, :parsed_links, :sanitizer, :profiles

  attribute :processing_ids, :processing_flags, :profile_asset_urls, :thumbnail_preferences

  attribute :list_originals, :page_emojis
  attribute :tag_urls, :tag_profile_hosts, :account_tag_urls

  MAX_URLS = 512

  # Process-local, bounded memoization of syntax only. Never retain models,
  # resolved targets, viewer state or a mutable Addressable::URI.
  class ProfileLinks
    MAX_ENTRIES = 2048
    MAX_BYTES = 1024

    Link = Data.define(:url, :host, :port, :fragment) do
      def to_s
        url
      end
    end

    def initialize
      @entries = {}
      @lock = Mutex.new
    end

    def fetch(url)
      return yield if url.bytesize > MAX_BYTES

      cached = @lock.synchronize { @entries[url] }
      ProfileCacheMetrics.counts&.record(:links, cached)
      return cached if cached

      uri = yield
      return uri if uri.userinfo || uri.to_s.bytesize > MAX_BYTES

      link = Link.new(uri.to_s.freeze, uri.host&.freeze, uri.port, uri.fragment&.freeze)
      @lock.synchronize do
        @entries.shift if @entries.size >= MAX_ENTRIES
        @entries[url] = link
      end
    end
  end

  PROFILE_LINKS = ProfileLinks.new

  class << self
    def for_page(statuses, authenticated: false, list_originals: nil, preload_emojis: false, &block)
      # Sanitize keeps mutable transformer state. Never share an instance
      # between render blocks or put it on the Formatter singleton.
      memo = {}.compare_by_identity
      page = with_quotes(statuses)
      if authenticated
        # Status#urls checks all mentions, including silent ones, for link filtering.
        remote = page.map { |status| status.reblog || status }.uniq.reject(&:local?)
        preload(remote, mentions: :account)
      end
      links = candidates(page, memo)
      ids = (page.map(&:id) + page.filter_map(&:reblog_of_id)).compact.uniq
      set(list_originals: list_originals, tag_urls: {}, tag_profile_hosts: {}, account_tag_urls: {},
          profile_asset_urls: {}, thumbnail_preferences: {}.compare_by_identity,
          processing_ids: ids, processing_flags: nil, sanitizer: Sanitize.new(Sanitize::Config::MASTODON_STRICT), profiles: memo,
          parsed_links: links, page_emojis: nil, **lookups(links)) do
        self.page_emojis = TimelineEmojis.new(page) if preload_emojis
        block.call
      end
    end

    # Preserve EXISTS semantics (including non-string keys) and only snapshot
    # flags when a status is actually serialized. Never cache across pages.
    def processing(id, redis)
      if processing_flags.nil? && processing_ids&.many? && processing_ids.include?(id)
        results = redis.pipelined do |pipeline|
          processing_ids.each { |key| pipeline.exists?("statuses/#{key}/processing") }
        end
        self.processing_flags = processing_ids.zip(results).to_h
      end

      return processing_flags[id] if processing_flags&.key?(id)

      redis.exists?("statuses/#{id}/processing")
    end

    # Tag#to_param is the exact tag name. Keep case and Unicode intact.
    def tag_url_for(name)
      return yield unless tag_urls && name.is_a?(String)

      memoize_tag(tag_urls, name) { yield }
    end

    # A tag can be shared by many authors. Never share an author's page
    # solely by tag name, or trust an account id in lieu of profile inputs.
    def account_tag_url_for(pages, account, tag)
      return yield unless account_tag_urls && account && tag.name.is_a?(String)

      key = [pages, account.local?, -account.username.to_s, -account.domain.to_s, -account.url.to_s, -tag.name.to_s]
      memoize_tag(account_tag_urls, key) { yield }
    end

    def tag_profile_host(account)
      return yield unless tag_profile_hosts

      key = [-account.username.to_s, -account.domain.to_s, -account.url.to_s]
      memoize_tag(tag_profile_hosts, key) { yield }
    end

    def profile(account, field)
      return yield unless profiles

      values = profiles[account] ||= {}
      values.fetch(field) { values[field] = yield }
    end

    def parse(href)
      parsed_links&.[](href) || Addressable::URI.parse(href).normalize
    end

    def account_path(url)
      return [url, nil] unless url.match?(%r{/(?:tagged/|with_replies|media|following|followers)})

      account_url, path = url.match(%r{^(.+)(/tagged/[^/]+|/with_replies|/media|/following|/followers).*$}).to_a.values_at(1, 2)
      [account_url.presence || url, path]
    end

    def status_path(url)
      url.end_with?('/references') ? [url.delete_suffix('/references'), '/references'] : [url, nil]
    end

    def cached_entity(type, url)
      resolved = entities&.[](type)
      return yield unless resolved

      resolved.fetch(url) { yield }
    end

    def emoji(uri)
      return emojis_by_uri[uri] if emojis_by_uri&.key?(uri)

      CustomEmoji.find_by(uri: uri)
    end

    def redirect(url)
      return redirects_by_url[url] if redirects_by_url&.key?(url)

      RedirectLink.find_by(url: url)
    end

    private

    def memoize_tag(cache, key)
      cache.fetch(key) do
        value = yield
        cache[key] = value if cache.size < MAX_URLS
        value
      end
    end

    def with_quotes(statuses)
      sources = statuses + statuses.filter_map(&:reblog)
      quoting = sources.select(&:quote_id)
      return statuses if quoting.empty?

      preload(quoting, :quote)
      quotes = quoting.filter_map(&:quote).uniq
      Status.preload_cacheable_associations(quotes) if quotes.any?
      statuses + quotes
    end

    def preload(records, associations)
      ActiveRecord::Associations::Preloader.new(records: records, associations: associations).call if records.any?
    end

    def lookups(links)
      return { emojis_by_uri: nil, redirects_by_url: nil, entities: nil } if links.empty?

      urls = links.values.map(&:to_s).uniq

      emojis = CustomEmoji.where(uri: urls).group_by(&:uri)
      redirects = RedirectLink.where(url: urls).index_by(&:url)
      # URI is not unique for emojis. Preserve find_by on ambiguous matches.
      index = urls.index_with { |url| emojis[url]&.first }
      emojis.each { |uri, rows| index.delete(uri) if rows.many? }

      { emojis_by_uri: index, redirects_by_url: urls.index_with { |url| redirects[url] }, entities: resolve_entities(links) }
    end

    # Preserve cached nil values and verified aliases. New matches and
    # misses are page-local, never written over shared discovery results.
    def resolve_entities(links)
      statuses = {}
      accounts = {}
      links.each_value do |uri|
        next if uri.host.blank?

        # Parsed links are normalized, including the hostname and default port.
        domain = uri.port ? "#{uri.host}:#{uri.port}" : uri.host
        next if TagManager.instance.local_domain?(domain) || TagManager.instance.web_domain?(domain)

        url = uri.fragment ? uri.to_s.partition('#').first : uri.to_s
        status_url = status_path(url).first
        account_url = account_path(url).first
        statuses[status_url] ||= EntityCache.instance.resource_url_cache_key(:holding_status_v2, status_url)
        accounts[account_url] ||= EntityCache.instance.resource_url_cache_key(:holding_account_v2, account_url)
      end

      keys = statuses.values + accounts.values
      return {} if keys.empty?

      cache = Rails.cache.read_multi(*keys)
      preload(cache.values.grep(Status), account: :moved_to_account)
      preload(cache.values.grep(Account), :moved_to_account)
      {
        holding_status_v2: resolve_urls(statuses, cache) { |urls| ActivityPub::KnownResourceResolver.statuses_for(urls) },
        holding_account_v2: resolve_urls(accounts, cache) { |urls| ActivityPub::KnownResourceResolver.accounts_for(urls) },
      }
    end

    # Keep the original URL as the page key so rendering does not hash it
    # again. A cached nil is distinct from a missing or ambiguous lookup.
    def resolve_urls(keys, cache)
      resolved = {}
      missing = []
      keys.each do |url, key|
        if cache.key?(key)
          resolved[url] = cache[key]
        else
          missing << url
        end
      end
      resolved.merge!(yield(missing))
    end

    def candidates(statuses, memo)
      urls = {}
      accounts = Set.new
      statuses.each do |item|
        status = item.reblog || item

        collect(urls, status.text) unless status.local?
        if status.association(:preview_cards).loaded?
          card = status.preview_card
          add_url(urls, card.url) if card
        end
        accounts << item.account << status.account
        break if urls.size >= MAX_URLS
      end

      accounts.each do |account|
        break if urls.size >= MAX_URLS
        next if account.local? || account.suspended?

        collect(urls, account.note, profile: true)
        fields = account.fields
        memo[account] = { fields: fields }
        fields.each { |field| collect(urls, field.value, profile: true) }
      end
      urls
    end

    def collect(urls, html, profile: false)
      return if urls.size >= MAX_URLS || html.blank?

      html.scan(/\bhref\s*=\s*["']([^"']+)["']/i) do |(href)|
        add_url(urls, CGI.unescapeHTML(href), profile: profile)
        break if urls.size >= MAX_URLS
      end
    end

    def add_url(urls, url, profile: false)
      return if urls.size >= MAX_URLS || url.nil? || !url.start_with?('https://', 'http://') || url.bytesize > 4096 || url.include?("\0")

      urls[url] ||= if profile
                      PROFILE_LINKS.fetch(url) { Addressable::URI.parse(url).normalize }
                    else
                      Addressable::URI.parse(url).normalize
                    end
    rescue ArgumentError, Addressable::URI::InvalidURIError, IDN::Idna::IdnaError
      nil
    end
  end
end
