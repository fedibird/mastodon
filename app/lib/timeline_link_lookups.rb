# frozen_string_literal: true

# Hrefs in the original HTML are lookup hints only. Formatter still decides
# which links survive sanitization and which entity or redirect takes priority.
class TimelineLinkLookups < ActiveSupport::CurrentAttributes
  attribute :emojis_by_uri, :redirects_by_url, :entities

  MAX_URLS = 512

  class << self
    def for_page(statuses, &block)
      urls = candidates(statuses)
      return yield if urls.empty?

      emojis = CustomEmoji.where(uri: urls).group_by(&:uri)
      redirects = RedirectLink.where(url: urls).index_by(&:url)
      # URI is not unique for emojis. Preserve find_by on ambiguous matches.
      index = urls.index_with { |url| emojis[url]&.first }
      emojis.each { |uri, rows| index.delete(uri) if rows.many? }

      keys = urls.flat_map do |url|
        %i(holding_status_v2 holding_account_v2).map { |type| EntityCache.instance.resource_url_cache_key(type, url) }
      end
      set(emojis_by_uri: index, redirects_by_url: urls.index_with { |url| redirects[url] }, entities: Rails.cache.read_multi(*keys), &block)
    end

    def cached_entity(type, url)
      return yield unless entities

      entities.fetch(EntityCache.instance.resource_url_cache_key(type, url)) { yield }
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

    def candidates(statuses)
      urls = Set.new
      accounts = Set.new
      statuses.each do |item|
        status = item.reblog || item

        collect(urls, status.text) unless status.local?
        accounts << item.account << status.account
        break if urls.size >= MAX_URLS
      end

      accounts.each do |account|
        break if urls.size >= MAX_URLS
        next if account.local? || account.suspended?

        collect(urls, account.note)
        account.fields.each { |field| collect(urls, field.value) }
      end
      urls.to_a
    end

    def collect(urls, html)
      return if urls.size >= MAX_URLS || html.blank?

      html.scan(/\bhref\s*=\s*["']([^"']+)["']/i) do |(href)|
        url = CGI.unescapeHTML(href)
        urls << url if url.start_with?('https://', 'http://') && url.bytesize <= 4096
        break if urls.size >= MAX_URLS
      end
    end
  end
end
