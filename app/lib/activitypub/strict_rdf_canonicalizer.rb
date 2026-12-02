# frozen_string_literal: true

# Verification-only limits around the upstream safe RDF conversion.
# Keep the original Fedibird single-root, expanded/flattened node, statement,
# and named-graph restrictions.
class ActivityPub::StrictRdfCanonicalizer
  include JsonLdHelper

  MAX_EXPANDED_NODES = 10_000
  MAX_STATEMENTS = 5_000

  def initialize(document_loader:)
    @document_loader = document_loader
  end

  def call(json)
    check_jsonld_limits!(json)
    options = { documentLoader: @document_loader, extractAllScripts: true }
    expanded = JSON::LD::API.expand(json, **options)
    check_jsonld_limits!(expanded, MAX_EXPANDED_NODES)
    raise InvalidLdDocument, 'Expected a single expanded JSON-LD root' unless expanded.is_a?(Array) && expanded.size == 1 && expanded.first.is_a?(Hash)

    graph = build_graph(expanded, options)
    raise InvalidLdDocument, 'Empty RDF graph' if graph.empty?

    graph.dump(:normalize)
  end

  private

  def build_graph(expanded, options)
    graph = RDF::Graph.new
    count = 0
    validate_flattened = ->(value) { check_jsonld_limits!(value, MAX_EXPANDED_NODES) }

    JSON::LD::API.toRdf(expanded, expanded: true, safe: true, validate_flattened: validate_flattened, **options) do |statement|
      count += 1
      raise InvalidLdDocument, 'RDF statement limit exceeded' if count > MAX_STATEMENTS
      raise InvalidLdDocument, 'Invalid RDF statement' unless statement.valid? && !statement.graph?

      graph << statement
    end

    graph
  end
end
