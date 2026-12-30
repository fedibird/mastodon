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

  # Anonymous reaction groups share one exclusion list within this page only.
  def silenced_account_ids
    @silenced_account_ids ||= Account.excluded_silenced_account_ids.map(&:to_s).freeze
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
    pairs = @rows.keys
    domain = pairs.first.first
    rows = if pairs.all? { |host, _| host == domain }
             CustomEmoji.where(domain: domain, shortcode: pairs.map(&:last), disabled: false)
           else
             rows_across_domains(pairs)
           end

    @rows.merge!(rows.index_by { |emoji| [emoji.domain, emoji.shortcode] })
  end

  # Expand the two arrays in lockstep to use the (shortcode, domain) index
  # without planning an OR branch per domain. Local domains are SQL NULL.
  def rows_across_domains(pairs)
    local, remote = pairs.partition { |host, _| host.nil? }
    domains, codes = remote.transpose
    sql = <<~SQL
      SELECT custom_emojis.* FROM "custom_emojis"
      JOIN unnest(ARRAY[?]::text[], ARRAY[?]::text[]) AS wanted(code, host)
        ON custom_emojis.shortcode = wanted.code AND custom_emojis.domain = wanted.host
      WHERE NOT custom_emojis.disabled
      UNION ALL
      SELECT custom_emojis.* FROM "custom_emojis"
      WHERE domain IS NULL AND shortcode IN (?) AND NOT disabled
    SQL
    CustomEmoji.find_by_sql([sql, codes, domains, local.map(&:last)])
  end
end
