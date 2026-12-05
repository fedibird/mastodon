# frozen_string_literal: true

module CompactRestBenchmark
  # Status-body comparison. NestedQuoteSerializer projection differences are
  # recorded and are not treated as an API defect.
  class Equivalence
    CONTENT_FIELDS = %w(
      content spoiler_text visibility sensitive language
      favourited reblogged muted bookmarked pinned
      replies_count reblogs_count favourites_count
    ).freeze
    ACCOUNT_FIELDS = %w(username acct display_name locked bot).freeze
    RELATIONSHIP_FIELDS = %w(
      following followed_by blocking blocked_by muting requested
      domain_blocking showing_reblogs notifying subscribing
    ).freeze
    UNCOMPARED = %w(account_note account_fields preview_card emoji_reaction_account_ids application).freeze
    SHAPE_NOTES = %w(
      top_level_array_versus_object
      account_reblog_quote_are_ids_on_compact
      relationships_embedded_on_compact_only
      nested_quote_serializer_omits_further_quote
    ).freeze

    def self.compare(nested, compact)
      new(nested, compact).compare
    end

    def self.compare_relationships(compact_rows, endpoint_rows)
      new([], { 'relationships' => [] }).relationship_report(compact_rows, endpoint_rows)
    end

    def initialize(nested, compact)
      @nested = nested
      @compact = compact
    end

    def compare
      problems = [Envelope.problem(@nested, :nested), Envelope.problem(@compact, :compact)].compact
      return base.merge('equivalent' => false, 'shape_errors' => problems) if problems.any?

      mismatches = content_mismatches + binding_mismatches + reference_mismatches
      base.merge(
        'equivalent' => mismatches.empty? && primary_ids == compact_primary_ids && referenced_multiset == compact_referenced_multiset,
        'primary_ids_match' => primary_ids == compact_primary_ids,
        'primary_count' => primary_ids.size,
        'referenced_ids_match' => referenced_multiset == compact_referenced_multiset,
        'referenced_duplicate_count' => duplicate_count(referenced_multiset) + duplicate_count(compact_referenced_multiset),
        'account_bindings_match' => binding_mismatches.empty?,
        'content_field_mismatches' => mismatches.uniq.sort,
        'uncompared' => UNCOMPARED
      )
    end

    def relationship_report(compact_rows, endpoint_rows)
      left = index_relationships(compact_rows)
      right = index_relationships(endpoint_rows)
      shared = left.keys & right.keys
      {
        'ids_match' => left.keys.sort == right.keys.sort,
        'compact_only_count' => (left.keys - right.keys).size,
        'endpoint_only_count' => (right.keys - left.keys).size,
        'shared_field_mismatches' => shared_mismatches(left, right, shared),
      }
    end

    private

    def base
      {
        'shape_errors' => [],
        'expected_shape_differences' => SHAPE_NOTES,
        'uncompared' => UNCOMPARED,
      }
    end

    def primary_ids
      @nested.map { |row| row['id'] }
    end

    def compact_primary_ids
      @compact['statuses'].map { |row| row['id'] }
    end

    def referenced_multiset
      collect_ids(@nested).sort - primary_ids
    end

    def compact_referenced_multiset
      @compact['referenced_statuses'].map { |row| row['id'] }.sort
    end

    def collect_ids(rows)
      Array(rows).flat_map do |row|
        next [] unless row.is_a?(Hash) && row['id'].is_a?(String)

        [row['id']] + collect_ids([row['reblog']]) + collect_ids([row['quote']])
      end
    end

    def duplicate_count(ids)
      ids.size - ids.uniq.size
    end

    def content_mismatches
      quote_nodes = quote_node_ids(@nested)
      ids = primary_ids | referenced_multiset.uniq
      ids.flat_map do |id|
        left = find_node(@nested, id)
        right = find_node(@compact['statuses'] + @compact['referenced_statuses'], id)
        next ['missing_node'] if left.nil? || right.nil?

        field_names(left, right, quote_nodes.include?(id))
      end
    end

    def field_names(left, right, nested_quote)
      names = CONTENT_FIELDS.reject { |field| left[field] == right[field] }
      names << 'poll' unless polls_match?(left['poll'], right['poll'])
      names << 'media' unless media_match?(left['media_attachments'], right['media_attachments'])
      names << 'filtered' unless filters_match?(left['filtered'], right['filtered'])
      names << 'emojis' unless emoji_shortcodes(left) == emoji_shortcodes(right)
      names << 'emoji_reactions' unless reaction_names(left) == reaction_names(right)
      names << 'reblog_id' unless reference(left, 'reblog') == reference(right, 'reblog')
      names << 'quote_id' unless nested_quote || reference(left, 'quote') == reference(right, 'quote')
      names
    end

    def binding_mismatches
      accounts = @compact['accounts'].index_by { |row| row['id'] }
      (primary_ids | referenced_multiset.uniq).each_with_object([]) do |id, found|
        left = find_node(@nested, id)
        right = find_node(@compact['statuses'] + @compact['referenced_statuses'], id)
        next if left.nil? || right.nil?

        nested_account = left['account']
        compact_id = right['account']
        compact_account = accounts[compact_id]
        found << 'account_binding' unless nested_account.is_a?(Hash) && nested_account['id'] == compact_id && compact_account
        next unless nested_account.is_a?(Hash) && compact_account

        ACCOUNT_FIELDS.each do |field|
          found << "account_#{field}" unless nested_account[field] == compact_account[field]
        end
      end
    end

    def reference_mismatches
      found = []
      compact_ids = (compact_primary_ids + compact_referenced_multiset).uniq
      @compact['statuses'].each do |row|
        [reference(row, 'reblog'), reference(row, 'quote')].compact.each do |target|
          found << 'unresolved_reference' unless compact_ids.include?(target)
        end
      end
      found
    end

    def reference(node, key)
      value = node[key]
      return value['id'] if value.is_a?(Hash) && value['id'].is_a?(String)
      return value if value.is_a?(String) && !value.empty?
      return node['quote_id'] if key == 'quote' && node['quote_id'].is_a?(String) && !node['quote_id'].empty?

      nil
    end

    def polls_match?(left, right)
      return true if left.nil? && right.nil?
      return false unless left.is_a?(Hash) && right.is_a?(Hash)

      left['id'] == right['id'] && option_titles(left) == option_titles(right) && left['multiple'] == right['multiple']
    end

    def option_titles(poll)
      Array(poll['options']).map { |option| option.is_a?(Hash) ? option['title'] : nil }
    end

    def media_match?(left, right)
      media_rows(left) == media_rows(right)
    end

    def media_rows(rows)
      Array(rows).map { |row| row.is_a?(Hash) ? [row['id'], row['type'], row['description']] : nil }
    end

    def filters_match?(left, right)
      filter_rows(left) == filter_rows(right)
    end

    def filter_rows(rows)
      Array(rows).map do |row|
        next nil unless row.is_a?(Hash)

        filter = row['filter']
        action = filter.is_a?(Hash) ? filter['filter_action'] : nil
        [filter.is_a?(Hash) ? filter['id'] : filter, action, Array(row['keyword_matches']).sort]
      end
    end

    def emoji_shortcodes(node)
      Array(node['emojis']).map { |emoji| emoji.is_a?(Hash) ? emoji['shortcode'] : nil }.sort
    end

    def reaction_names(node)
      Array(node['emoji_reactions']).map { |row| row.is_a?(Hash) ? [row['name'], row['count']] : nil }
    end

    def quote_node_ids(rows)
      Array(rows).flat_map do |row|
        next [] unless row.is_a?(Hash)

        ids = quote_node_ids([row['reblog']])
        quote = row['quote']
        ids << quote['id'] if quote.is_a?(Hash) && quote['id'].is_a?(String)
        ids + (quote.is_a?(Hash) ? quote_node_ids([quote]) : [])
      end
    end

    def find_node(rows, id)
      Array(rows).each do |row|
        next unless row.is_a?(Hash)

        return row if row['id'] == id

        found = find_node([row['reblog'], row['quote']], id)
        return found if found
      end
      nil
    end

    def index_relationships(rows)
      Array(rows).each_with_object({}) do |row, indexed|
        next unless row.is_a?(Hash) && row['id'].is_a?(String)

        indexed[row['id']] = row
      end
    end

    def shared_mismatches(left, right, shared)
      shared.flat_map do |id|
        RELATIONSHIP_FIELDS.reject { |field| left[id][field] == right[id][field] }
      end.uniq.sort
    end
  end
end
