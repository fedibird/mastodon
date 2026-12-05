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
    RELATIONSHIP_BOOLEANS = %w(
      following delivery_following showing_reblogs notifying notifying_reblogs
      followed_by blocking blocked_by muting muting_notifications
      requested requested_by domain_blocking endorsed
    ).freeze
    UNCOMPARED = %w(
      account_note account_fields preview_card application
      poll_votes_count poll_voters_count poll_voted poll_own_votes
      media_url media_preview_url emoji_url emoji_static_url
      emoji_reaction_me emoji_reaction_account_ids
      relationship_note relationship_languages
    ).freeze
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

    def self.blank_relationship(id)
      RELATIONSHIP_BOOLEANS.index_with { false }.merge('id' => id.to_s, 'account_subscribing' => {})
    end

    def initialize(nested, compact)
      @nested = nested
      @compact = compact
    end

    def compare
      problems = [Envelope.problem(@nested, :nested), Envelope.problem(@compact, :compact)].compact
      if problems.any?
        return base.merge('equivalent' => false, 'shape_errors' => problems, 'compact_duplicate_referenced_rows' => compact_duplicate_referenced_rows)
      end

      mismatches = collected_mismatches
      sets_match = referenced_id_set == compact_referenced_id_set
      base.merge(
        'equivalent' => mismatches.empty? && primary_ids == compact_primary_ids && sets_match && compact_duplicate_referenced_rows.zero?,
        'primary_ids_match' => primary_ids == compact_primary_ids,
        'primary_count' => primary_ids.size,
        'referenced_ids_match' => sets_match,
        'nested_embed_count' => nested_embed_count,
        'compact_duplicate_referenced_rows' => compact_duplicate_referenced_rows,
        'account_bindings_match' => binding_mismatches.empty?,
        'content_field_mismatches' => mismatches.uniq.sort,
        'uncompared' => UNCOMPARED,
        'equivalence_scope' => 'compared_fields_only'
      )
    end

    def relationship_report(compact_rows, endpoint_rows)
      left = index_relationships(compact_rows)
      right = index_relationships(endpoint_rows)
      shared = left.keys & right.keys
      mismatches = shared_mismatches(left, right, shared)
      endpoint_only = (right.keys - left.keys).size
      {
        'ids_match' => left.keys.sort == right.keys.sort,
        'compact_only_count' => (left.keys - right.keys).size,
        'endpoint_only_count' => endpoint_only,
        'known_extra_relationship_ids' => (left.keys - right.keys).size,
        'shared_values_match' => mismatches.empty?,
        'acceptable' => mismatches.empty? && endpoint_only.zero?,
        'compared_relationship_fields' => RELATIONSHIP_BOOLEANS + %w(account_subscribing),
        'uncompared_relationship_fields' => %w(note languages),
        'shared_field_mismatches' => mismatches,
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

    def referenced_id_set
      (reference_targets(@nested).reject { |id| second_hop_only?(id) } - primary_ids).uniq.sort
    end

    def second_hop_only?(id)
      nested_quote_only_ids.include?(id) && !direct_reference_ids.include?(id)
    end

    def direct_reference_ids
      occurrences(@nested).reject { |item| item[:role] == 'nested_quote' }.flat_map do |item|
        [reference(item[:node], 'reblog'), explicit_quote_id(item[:node]) || embedded_quote_id(item[:node])]
      end.compact
    end

    def compact_referenced_id_set
      @compact['referenced_statuses'].map { |row| row['id'] }.uniq.sort
    end

    def compact_duplicate_referenced_rows
      rows = @compact.is_a?(Hash) ? @compact['referenced_statuses'] : nil
      return nil unless rows.is_a?(Array)

      ids = rows.map { |row| row.is_a?(Hash) ? row['id'] : nil }
      ids.size - ids.uniq.size
    end

    def nested_embed_count
      reference_targets(@nested).count { |id| !primary_ids.include?(id) }
    end

    def reference_targets(rows)
      Array(rows).flat_map do |row|
        next [] unless row.is_a?(Hash)

        [reference(row, 'reblog'), reference(row, 'quote')].compact + reference_targets([row['reblog'], row['quote']])
      end
    end

    def content_mismatches
      ids = (primary_ids | referenced_id_set | compact_referenced_id_set).uniq
      ids.flat_map { |id| compare_id(id) }
    end

    def collected_mismatches
      found = content_mismatches + binding_mismatches + reference_mismatches + account_set_mismatches
      found.concat(account_id_mismatches)
      found.concat(relationship_coverage_mismatches)
      found.concat(compact_reference_shape_mismatches)
      found.concat(quote_id_conflicts(@nested) + quote_id_conflicts(@compact['statuses']) + quote_id_conflicts(@compact['referenced_statuses']))
      found << 'compact_duplicate_referenced_row' if compact_duplicate_referenced_rows.positive?
      found
    end

    def compare_id(id)
      compact = compact_nodes(id)
      found = occurrences(@nested).select { |item| item[:id] == id }
      return ['missing_node'] if compact.empty? || found.empty?

      full = found.reject { |item| item[:role] == 'nested_quote' }
      quotes = found.select { |item| item[:role] == 'nested_quote' }
      compared = (full.empty? ? quotes : full).map { |item| item[:node] }
      names = []
      names << 'projection_conflict' if signatures(compared).uniq.size > 1 || signatures(compact).uniq.size > 1
      canonical = compact.first
      full.each { |item| names.concat(field_names(item[:node], canonical, false)) }
      quotes.each { |item| names.concat(field_names(item[:node], canonical, true)) }
      names
    end

    def compact_nodes(id)
      (@compact['statuses'] + @compact['referenced_statuses']).select { |row| row['id'] == id }
    end

    def occurrences(rows, role = 'primary')
      Array(rows).flat_map do |row|
        next [] unless row.is_a?(Hash) && row['id'].is_a?(String)

        [{ id: row['id'], node: row, role: role }] + occurrences([row['reblog']], 'reblog') + occurrences([row['quote']], 'nested_quote')
      end
    end

    def signatures(nodes)
      nodes.map { |node| CONTENT_FIELDS.map { |field| node[field] } }
    end

    def field_names(left, right, nested_quote)
      names = CONTENT_FIELDS.reject { |field| left[field] == right[field] }
      names << 'poll' unless polls_match?(left['poll'], right['poll'])
      names << 'media' unless media_match?(left['media_attachments'], right['media_attachments'])
      names << 'filtered' unless filters_match?(left['filtered'], right['filtered'])
      names << 'emojis' unless emoji_shortcodes(left) == emoji_shortcodes(right)
      names << 'emoji_reactions' unless reaction_names(left) == reaction_names(right)
      names << 'reblog_id' unless reference(left, 'reblog') == reference(right, 'reblog')
      names.concat(quote_field_mismatches(left, right, nested_quote))
      names
    end

    def quote_field_mismatches(left, right, nested_quote)
      quote_id_pair_mismatches(left, right) + quote_embed_mismatches(left, right, nested_quote)
    end

    def quote_id_pair_mismatches(left, right)
      left_kind, left_value = quote_id_kind(left)
      right_kind, right_value = quote_id_kind(right)
      return ['quote_id'] if left_kind == :invalid || right_kind == :invalid
      return ['quote_id'] if left_kind != right_kind
      return ['quote_id'] if left_kind == :string && left_value != right_value
      return ['quote_id'] if left_kind == :absent && (embedded_quote_id(left) || embedded_quote_id(right))

      []
    end

    def quote_id_kind(node)
      return [:absent, nil] unless node.is_a?(Hash) && node.key?('quote_id')

      value = node['quote_id']
      return [:absent, nil] if value.nil?
      return [:string, value] if value.is_a?(String) && !value.empty?

      [:invalid, nil]
    end

    def quote_embed_mismatches(left, right, nested_quote)
      return [] if nested_quote
      return ['quote'] unless quote_key?(left) == quote_key?(right)

      embedded_quote_id(left) == embedded_quote_id(right) ? [] : ['quote']
    end

    def quote_key?(node)
      node.is_a?(Hash) && node.key?('quote')
    end

    def quote_id_conflicts(rows)
      Array(rows).flat_map do |row|
        next [] unless row.is_a?(Hash)

        explicit = explicit_quote_id(row)
        embedded = embedded_quote_id(row)
        conflict = explicit && embedded && explicit != embedded ? ['quote_id_conflict'] : []
        conflict + quote_id_conflicts([row['reblog'], row['quote']])
      end
    end

    def explicit_quote_id(node)
      return nil unless node.is_a?(Hash)

      value = node['quote_id']
      value.is_a?(String) && !value.empty? ? value : nil
    end

    def embedded_quote_id(node)
      return nil unless node.is_a?(Hash)

      value = node['quote']
      return value['id'] if value.is_a?(Hash) && value['id'].is_a?(String) && !value['id'].empty?
      return value if value.is_a?(String) && !value.empty?

      nil
    end

    def nested_quote_only_ids
      occurrences(@nested).select { |item| item[:role] == 'nested_quote' }.filter_map { |item| explicit_quote_id(item[:node]) }
    end

    def binding_mismatches
      accounts = @compact['accounts'].index_by { |row| row['id'] }
      (primary_ids | referenced_id_set).flat_map do |id|
        compact_nodes(id).flat_map do |right|
          occurrences(@nested).select { |item| item[:id] == id }.flat_map { |item| bind_pair(item[:node], right, accounts) }
        end
      end
    end

    def bind_pair(left, right, accounts)
      nested_account = left['account']
      compact_id = right['account']
      compact_account = accounts[compact_id]
      found = []
      found << 'account_binding' unless nested_account.is_a?(Hash) && nested_account['id'] == compact_id && compact_account
      return found unless nested_account.is_a?(Hash) && compact_account

      ACCOUNT_FIELDS.each { |field| found << "account_#{field}" unless nested_account[field] == compact_account[field] }
      found
    end

    def account_id_mismatches
      rows = Array(@compact.is_a?(Hash) ? @compact['statuses'] : nil) + Array(@compact.is_a?(Hash) ? @compact['referenced_statuses'] : nil)
      rows.flat_map do |row|
        next ['account_id'] unless row.is_a?(Hash)

        account_id = row['account']
        account_id.is_a?(String) && !account_id.empty? ? [] : ['account_id']
      end
    end

    def relationship_coverage_mismatches
      return [] unless @compact.is_a?(Hash)

      accounts = Array(@compact['accounts']).filter_map { |row| row['id'] if row.is_a?(Hash) && row['id'].is_a?(String) }
      rels = Array(@compact['relationships'])
      ids = rels.map { |row| row.is_a?(Hash) ? row['id'] : nil }
      found = []
      found << 'relationship_missing' if (accounts - ids.compact).any?
      found << 'relationship_extra' if (ids.compact - accounts).any?
      found << 'relationship_bad_row' if rels.any? { |row| !relationship_row?(row) }
      found
    end

    def relationship_row?(row)
      row.is_a?(Hash) && row['id'].is_a?(String) && !row['id'].empty? && subscription_value(row) &&
        RELATIONSHIP_BOOLEANS.all? { |field| row[field] == true || row[field] == false }
    end

    def subscription_value(row)
      row.is_a?(Hash) && row.key?('account_subscribing') && row['account_subscribing'].is_a?(Hash)
    end

    def account_set_mismatches
      used = (@compact['statuses'] + @compact['referenced_statuses']).map { |row| row['account'] }.grep(String).uniq
      listed = @compact['accounts'].map { |row| row['id'] }
      found = []
      found << 'missing_account' if (used - listed).any?
      found << 'extra_account' if (listed - used).any?
      found
    end

    def reference_mismatches
      known = (compact_primary_ids + compact_referenced_id_set).uniq
      optional = optional_second_hop_quotes
      compact_rows.flat_map do |row|
        %w(reblog quote).filter_map do |key|
          target = compact_reference_id(row, key)
          next if target.nil? || known.include?(target)
          next if key == 'quote' && optional.include?(target)

          'unresolved_reference'
        end
      end
    end

    def optional_second_hop_quotes
      quoted = compact_rows.filter_map { |row| compact_reference_id(row, 'quote') }
      quoted.uniq - collected_quote_ids
    end

    def collected_quote_ids
      Array(@compact.is_a?(Hash) ? @compact['statuses'] : nil).flat_map do |row|
        reblog = compact_rows.find { |item| item.is_a?(Hash) && item['id'] == compact_reference_id(row, 'reblog') }
        [compact_reference_id(row, 'quote'), explicit_quote_id(row), reblog && compact_reference_id(reblog, 'quote'), reblog && explicit_quote_id(reblog)]
      end.compact.uniq
    end

    def compact_reference_shape_mismatches
      compact_rows.flat_map do |row|
        %w(reblog quote).filter_map do |key|
          next unless row.key?(key)

          value = row[key]
          'compact_reference_shape' unless value.nil? || (value.is_a?(String) && !value.empty?)
        end
      end
    end

    def compact_rows
      return [] unless @compact.is_a?(Hash)

      Array(@compact['statuses']) + Array(@compact['referenced_statuses'])
    end

    def compact_reference_id(row, key)
      return nil unless row.is_a?(Hash)

      value = row[key]
      value.is_a?(String) && !value.empty? ? value : nil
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

    def index_relationships(rows)
      Array(rows).each_with_object({}) do |row, indexed|
        next unless row.is_a?(Hash) && row['id'].is_a?(String)

        indexed[row['id']] = row
      end
    end

    def shared_mismatches(left, right, shared)
      shared.flat_map { |id| relationship_field_mismatches(left[id], right[id]) }.uniq.sort
    end

    def relationship_field_mismatches(left, right)
      names = RELATIONSHIP_BOOLEANS.reject { |field| boolean_field?(left, field) && boolean_field?(right, field) && left[field] == right[field] }
      names << 'account_subscribing' unless subscription_value(left) && subscription_value(right) && left['account_subscribing'] == right['account_subscribing']
      names
    end

    def boolean_field?(row, field)
      row.key?(field) && (row[field] == true || row[field] == false)
    end
  end
end
