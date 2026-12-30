# frozen_string_literal: true

module CompactRestBenchmark
  # Rejects malformed envelopes instead of dropping bad rows.
  class Envelope
    COMPACT_KEYS = %w(statuses referenced_statuses accounts relationships).freeze

    def self.problem(json, mode)
      mode.to_sym == :compact ? compact_problem(json) : array_problem(json)
    end

    def self.primary_ids(json, mode)
      return nil if problem(json, mode)

      rows = mode.to_sym == :compact ? json['statuses'] : json
      rows.map { |row| row['id'] }
    end

    def self.compact_problem(json)
      return 'not_object' unless json.is_a?(Hash)

      COMPACT_KEYS.each do |key|
        return "missing_#{key}" unless json.key?(key)
        return "not_array_#{key}" unless json[key].is_a?(Array)
        found = id_problem(json[key])
        return found if found
      end
      nil
    end

    def self.array_problem(json)
      return 'not_array' unless json.is_a?(Array)

      id_problem(json)
    end

    def self.id_problem(rows)
      ids = []
      rows.each do |row|
        return 'bad_row' unless row.is_a?(Hash)
        return 'bad_id' unless row['id'].is_a?(String) && !row['id'].empty?
        ids << row['id']
      end
      return 'duplicate_id' if ids.uniq.size != ids.size

      nil
    end

    def self.relationship_problem(json, expected_ids)
      return 'not_array' unless json.is_a?(Array)

      ids = []
      json.each do |row|
        return 'bad_row' unless row.is_a?(Hash)
        return 'bad_id' unless row['id'].is_a?(String) && !row['id'].empty?
        ids << row['id']
      end
      return 'duplicate_id' if ids.uniq.size != ids.size
      return 'id_set_mismatch' unless ids.sort == Array(expected_ids).map(&:to_s).sort

      nil
    end
  end
end
