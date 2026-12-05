# frozen_string_literal: true

module CompactRestBenchmark
  # Compares a nested status array with a compact envelope. Shape differences
  # that the serializers always have are recorded separately from content drift.
  class Equivalence
    CONTENT_FIELDS = %w(
      content spoiler_text visibility sensitive language
      favourited reblogged muted bookmarked pinned
      replies_count reblogs_count favourites_count
    ).freeze
    RELATIONSHIP_FIELDS = %w(
      following followed_by blocking blocked_by muting requested
      domain_blocking showing_reblogs notifying subscribing
    ).freeze
    SHAPE_NOTES = %w(
      top_level_array_versus_object
      account_reblog_quote_are_ids_on_compact
      relationships_embedded_on_compact_only
    ).freeze

    def self.compare(nested, compact)
      new(nested, compact).compare
    end

    def self.compare_relationships(compact_rows, endpoint_rows)
      new([], { 'relationships' => compact_rows }).relationship_report(endpoint_rows)
    end

    def initialize(nested, compact)
      @nested = nested
      @compact = compact
    end

    def compare
      mismatches = content_mismatches
      {
        'equivalent' => mismatches.empty? && primary_ids == compact_primary_ids && referenced_ids == compact_referenced_ids && account_ids == compact_account_ids && unresolved.zero?,
        'primary_ids_match' => primary_ids == compact_primary_ids,
        'primary_count' => primary_ids.size,
        'referenced_ids_match' => referenced_ids == compact_referenced_ids,
        'referenced_count' => { 'nested' => referenced_ids.size, 'compact' => compact_referenced_ids.size },
        'account_ids_match' => account_ids == compact_account_ids,
        'account_count' => { 'nested' => account_ids.size, 'compact' => compact_account_ids.size },
        'unresolved_references' => unresolved,
        'content_field_mismatches' => mismatches,
        'expected_shape_differences' => SHAPE_NOTES,
      }
    end

    def relationship_report(endpoint_rows)
      left = index_relationships(@compact['relationships'])
      right = index_relationships(endpoint_rows)
      mismatches = relationship_mismatches(left, right)
      {
        'ids_match' => left.keys.sort == right.keys.sort,
        'count' => { 'compact' => left.size, 'endpoint' => right.size },
        'field_mismatches' => mismatches,
      }
    end

    private

    def primary_ids
      @primary_ids ||= array_ids(@nested)
    end

    def compact_primary_ids
      @compact_primary_ids ||= array_ids(@compact.is_a?(Hash) ? @compact['statuses'] : nil)
    end

    def nested_nodes
      @nested_nodes ||= collect_nodes(@nested, {})
    end

    def compact_nodes
      @compact_nodes ||= collect_nodes(Array(@compact && @compact['statuses']) + Array(@compact && @compact['referenced_statuses']), {})
    end

    def referenced_ids
      nested_nodes.keys - primary_ids
    end

    def compact_referenced_ids
      array_ids(@compact.is_a?(Hash) ? @compact['referenced_statuses'] : nil)
    end

    def account_ids
      nested_nodes.values.filter_map { |node| account_id(node['account']) }.uniq.sort
    end

    def compact_account_ids
      array_ids(@compact.is_a?(Hash) ? @compact['accounts'] : nil).sort
    end

    def unresolved
      compact_nodes.values.count { |node| !account_id(node['account']).nil? && !compact_account_ids.include?(account_id(node['account'])) }
    end

    def content_mismatches
      ids = (nested_nodes.keys & compact_nodes.keys)
      ids.each_with_object([]) do |id, found|
        found.concat(field_names(nested_nodes[id], compact_nodes[id]))
      end.uniq.sort
    end

    def field_names(left, right)
      names = CONTENT_FIELDS.reject { |field| left[field] == right[field] }
      names << 'poll_id' unless poll_id(left) == poll_id(right)
      names << 'media_ids' unless media_ids(left) == media_ids(right)
      names << 'filtered' unless filter_ids(left) == filter_ids(right)
      names << 'reblog_id' unless reference_id(left['reblog']) == reference_id(right['reblog'])
      names << 'quote_id' unless reference_id(left['quote']) == reference_id(right['quote']) || left['quote_id'].to_s == right['quote_id'].to_s
      names
    end

    def relationship_mismatches(left, right)
      left.keys.intersection(right.keys).each_with_object([]) do |id, found|
        RELATIONSHIP_FIELDS.each do |field|
          found << field unless left[id][field] == right[id][field]
        end
      end.uniq.sort
    end

    def index_relationships(rows)
      Array(rows).each_with_object({}) do |row, indexed|
        next unless row.is_a?(Hash) && row['id']

        indexed[row['id'].to_s] = row
      end
    end

    def collect_nodes(rows, into)
      Array(rows).each do |row|
        next unless row.is_a?(Hash) && row['id']

        into[row['id'].to_s] = row
        collect_nodes([row['reblog']], into) if row['reblog'].is_a?(Hash)
        collect_nodes([row['quote']], into) if row['quote'].is_a?(Hash)
      end
      into
    end

    def array_ids(rows)
      Array(rows).filter_map { |row| row['id'].to_s if row.is_a?(Hash) && row['id'] }
    end

    def account_id(account)
      return account.to_s if account.is_a?(String) || account.is_a?(Numeric)
      return account['id'].to_s if account.is_a?(Hash) && account['id']

      nil
    end

    def reference_id(value)
      return value.to_s if value.is_a?(String) || value.is_a?(Numeric)
      return value['id'].to_s if value.is_a?(Hash)

      nil
    end

    def poll_id(node)
      poll = node['poll']
      return poll['id'].to_s if poll.is_a?(Hash)
      return poll.to_s if poll.is_a?(String) || poll.is_a?(Numeric)

      nil
    end

    def media_ids(node)
      Array(node['media_attachments']).filter_map { |item| item['id'].to_s if item.is_a?(Hash) }.sort
    end

    def filter_ids(node)
      Array(node['filtered']).filter_map { |item| filter_identity(item) }.sort
    end

    def filter_identity(item)
      return item.to_s unless item.is_a?(Hash)

      filter = item['filter']
      filter.is_a?(Hash) ? filter['id'].to_s : filter.to_s
    end
  end
end
