# frozen_string_literal: true

require 'set'

module LdStructureHelper
  # Tests whether a compacted JSON-LD document can be read differently from
  # another document standing for the very same RDF dataset, by code that
  # reads the JSON tree rather than the dataset.
  # Call after check_jsonld_limits! on the compacted representation.
  def ambiguous_jsonld_structure?(json, described_ids = Set.new, known_term: false)
    case json
    when Array
      json.any? { |value| ambiguous_jsonld_structure?(value, described_ids, known_term: known_term) }
    when Hash
      return known_term && (json.keys - %w(@value @language)).any? if json.key?('@value')

      id      = json['id'] || json['@id']
      members = json.except('id', '@id', '@context')
      return true if id.is_a?(String) && members.present? && !described_ids.add?(id)

      # Keys compacted against our context are either our terms, or contain a colon.
      members.any? { |key, value| ambiguous_jsonld_structure?(value, described_ids, known_term: !key.start_with?('@') && key.exclude?(':')) }
    else
      false
    end
  end
end
