# frozen_string_literal: true

# A single page snapshot of enabled rows. Keep full models request-local so
# existing formatters, emoji boundaries and serializers use the same records.
class TimelineEmojis
  MAX_KEYS = 512
  MAX_BYTES = 256

  def initialize(statuses)
    @rows = {}
    accounts = Set.new
    statuses.each do |item|
      status = item.reblog || item
      collect(status.account.domain, status.text)
      collect(status.account.domain, status.spoiler_text)
      accounts << item.account << status.account
    end
    accounts.each do |account|
      collect(account.domain, account.emojifiable_text) unless account.suspended?
    end
    load_rows unless @rows.empty?
  end

  def fetch(shortcodes, domain)
    keys = shortcodes.map { |code| [domain, code] }
    return yield unless keys.all? { |key| @rows.key?(key) }

    keys.filter_map { |key| @rows[key] }
  end

  # Only cache public URLs for this page's records and URL origin. Keep
  # signed and otherwise parameterized URLs on the normal generation path.
  def image_url(emoji, style, origin)
    return yield unless @rows[[emoji.domain, emoji.shortcode]].equal?(emoji)
    return yield if emoji.image_file_name.blank?

    key = [emoji.id, emoji.local?, -emoji.image_file_name, -emoji.image_content_type.to_s,
           emoji.image_storage_schema_version, emoji.image_updated_at&.to_r, style, -origin]
    cached = LOCK.synchronize { PATHS[key] }
    return cached if cached

    path = yield
    return path if path.nil? || path.bytesize > 2048 || (path.include?('?') && !path.match?(/\A[^?]+\?original_ext=png\z/))

    LOCK.synchronize do
      PATHS.fetch(key) do
        PATHS.shift if PATHS.size >= 4096
        PATHS[key] = path.dup.freeze
      end
    end
  end

  private

  LOCK = Mutex.new
  PATHS = {}

  def collect(domain, text)
    return if @rows.size >= MAX_KEYS || text.blank?

    text.scan(CustomEmoji::SCAN_RE) do |code,|
      break if @rows.size >= MAX_KEYS

      @rows[[domain, code]] = nil if code.bytesize <= MAX_BYTES
    end
  end

  def load_rows
    # Group by domain to avoid the cross product of names and domains.
    scope = @rows.keys.group_by(&:first).map do |domain, pairs|
      CustomEmoji.where(domain: domain, shortcode: pairs.map(&:last))
    end.reduce(:or)
    @rows.merge!(scope.where(disabled: false).index_by { |emoji| [emoji.domain, emoji.shortcode] })
  end
end
