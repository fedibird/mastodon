# frozen_string_literal: true

# Verification-only conversion for json-ld 3.3.x. API.toRdf silently skips
# invalid statements, so checking its returned statements is not sufficient.
# Keep the standard flattening and normalization algorithms, but reject an
# invalid statement at the point where the converter would otherwise drop it.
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

    flattened = JSON::LD::API.flatten(expanded, nil, expanded: true, ordered: false, **options)
    check_jsonld_limits!(flattened, MAX_EXPANDED_NODES)
    graph = build_graph(flattened, options)
    raise InvalidLdDocument, 'Empty RDF graph' if graph.empty?

    graph.dump(:normalize)
  end

  private

  def build_graph(flattened, options)
    graph = RDF::Graph.new
    count = 0

    JSON::LD::API.new(flattened, nil, **options) do |api|
      flattened.each do |node|
        api.item_to_rdf(node) do |statement|
          count += 1
          raise InvalidLdDocument, 'RDF statement limit exceeded' if count > MAX_STATEMENTS
          raise InvalidLdDocument, 'Invalid RDF statement' unless statement.valid? && !statement.graph?

          graph << statement
        end
      end
    end

    graph
  end
end
