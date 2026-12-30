# frozen_string_literal: true

require 'json/ld'

# Backport of Mastodon's safe mode for json-ld 3.3.2. Keep the behavior of
# toRdf unchanged without safe: true. The optional validator preserves the
# Fedibird inbound canonicalizer's existing post-flattening resource limits.
module JSON
  module LD
    class API
      def self.toRdf(input, expanded: false, validate_flattened: nil, **options) # rubocop:disable Naming/MethodName
        unless block_given?
          results = []
          results.extend(RDF::Enumerable)
          toRdf(input, expanded: expanded, validate_flattened: validate_flattened, **options) do |stmt|
            results << stmt
          end
          return results
        end

        options = { extractAllScripts: true }.merge(options)

        flattened_input = API.flatten(input, nil, expanded: expanded, ordered: false, **options)
        validate_flattened&.call(flattened_input)

        API.new(flattened_input, nil, **options) do
          flattened_input.each do |node|
            item_to_rdf(node) do |statement|
              if statement.predicate.node?
                raise JsonLdError, 'Blank node predicate in RDF' if options[:safe]
                next unless options[:produceGeneralizedRdf]
              end

              unless statement.valid_extended?
                # Do not include untrusted statement contents in exception logs.
                raise JsonLdError, 'Invalid RDF statement' if options[:safe]
                next
              end

              yield statement
            end
          end
        end
      end
    end
  end
end
