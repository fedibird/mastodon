# frozen_string_literal: true

require 'rails_helper'

RSpec.shared_examples 'known identifier transport normalization' do
  def self.examples_for_requested_identifier(identifier)
    context "when the known identifier is #{identifier}" do
      let(:requested_uri) { identifier }
      let(:sent_uri) { Request.new(:get, identifier).normalized_uri }
      let(:identified_document) { { 'id' => identifier, 'type' => 'Note', '@context' => 'https://www.w3.org/ns/activitystreams' } }

      it 'accepts a direct response whose body id is the original identifier' do
        expect(sent_uri).not_to eq(requested_uri)
        stub_request(:get, sent_uri).to_return(body: Oj.dump(identified_document), headers: headers)

        expect(fetch_known_identifier.call(requested_uri)).to eq(identified_document)
        expect(a_request(:get, sent_uri)).to have_been_made.once
      end

      it 'rejects a body id that is only the normalized transport URI' do
        expect(sent_uri).not_to eq(requested_uri)
        normalized_document = identified_document.merge('id' => sent_uri)
        stub_request(:get, sent_uri).to_return(body: Oj.dump(normalized_document), headers: headers)

        expect(fetch_known_identifier.call(requested_uri)).to be_nil
      end

      it 'does not follow a redirect of the normalized request' do
        stub_request(:get, sent_uri).to_return(status: 302, headers: { 'Location' => redirect_uri })
        target = stub_request(:get, redirect_uri).to_return(body: Oj.dump(identified_document), headers: headers)

        expect(fetch_known_identifier.call(requested_uri)).to be_nil
        expect(target).not_to have_been_requested
      end
    end
  end

  [
    'https://origin.example:443/objects/note',
    'https://ORIGIN.EXAMPLE/objects/note',
  ].each { |identifier| examples_for_requested_identifier(identifier) }
end

RSpec.describe JsonLdHelper, type: :helper do
  let(:canonical_uri) { 'https://origin.example/objects/note' }
  let(:alias_uri) { 'https://alias.example/note' }
  let(:redirect_uri) { 'https://redirect.example/note' }
  let(:headers) { { 'Content-Type' => 'application/activity+json' } }
  let(:document) { { 'id' => canonical_uri, 'type' => 'Note', '@context' => 'https://www.w3.org/ns/activitystreams' } }

  describe '#fetch_resource' do
    it 'accepts a direct response from the known identifier' do
      stub_request(:get, canonical_uri).to_return(body: Oj.dump(document), headers: headers)

      expect(helper.fetch_resource(canonical_uri, true)).to eq(document)
    end

    it 'rejects an HTTP redirect for a known identifier without following it' do
      stub_request(:get, canonical_uri).to_return(status: 302, headers: { 'Location' => redirect_uri })
      target = stub_request(:get, redirect_uri).to_return(body: Oj.dump(document), headers: headers)

      expect(helper.fetch_resource(canonical_uri, true)).to be_nil
      expect(target).not_to have_been_requested
    end

    it 'does not allow caller-supplied follow options to override final identifier validation' do
      stub_request(:get, canonical_uri).to_return(status: 302, headers: { 'Location' => redirect_uri })
      target = stub_request(:get, redirect_uri).to_return(body: Oj.dump(document), headers: headers)

      expect(helper.fetch_resource(canonical_uri, true, request_options: { follow: { max_hops: 3 } })).to be_nil
      expect(target).not_to have_been_requested
    end

    it 'allows discovery via redirect when the discovered identifier is fetched directly' do
      stub_request(:get, alias_uri).to_return(status: 302, headers: { 'Location' => canonical_uri })
      canonical = stub_request(:get, canonical_uri).to_return(body: Oj.dump(document), headers: headers)

      expect(helper.fetch_resource(alias_uri, false)).to eq(document)
      expect(canonical).to have_been_requested.twice
    end

    it 'rejects a discovered identifier whose final request is redirected' do
      stub_request(:get, alias_uri).to_return(body: Oj.dump(document), headers: headers)
      stub_request(:get, canonical_uri).to_return(status: 302, headers: { 'Location' => redirect_uri })
      target = stub_request(:get, redirect_uri).to_return(body: Oj.dump(document), headers: headers)

      expect(helper.fetch_resource(alias_uri, false)).to be_nil
      expect(target).not_to have_been_requested
    end

    it 'rejects a direct non-object response' do
      stub_request(:get, canonical_uri).to_return(body: '[]', headers: headers)

      expect(helper.fetch_resource(canonical_uri, true)).to be_nil
    end
  end

  describe 'ActivityPub::Dereferencer' do
    subject(:dereferencer) { ActivityPub::Dereferencer.new(canonical_uri, permitted_origin: canonical_uri) }

    it 'accepts a directly served object with the expected identifier' do
      stub_request(:get, canonical_uri).to_return(body: Oj.dump(document), headers: headers)

      expect(dereferencer.object).to eq(document)
    end

    it 'rejects redirect responses without following them' do
      stub_request(:get, canonical_uri).to_return(status: 302, headers: { 'Location' => redirect_uri })
      target = stub_request(:get, redirect_uri).to_return(body: Oj.dump(document), headers: headers)

      expect(dereferencer.object).to be_nil
      expect(target).not_to have_been_requested
    end
  end
end

RSpec.describe 'JsonLdHelper#fetch_resource transport normalization', type: :helper do
  let(:redirect_uri) { 'https://redirect.example/note' }
  let(:headers) { { 'Content-Type' => 'application/activity+json' } }
  let(:fetch_known_identifier) { ->(uri) { helper.fetch_resource(uri, true) } }

  include_examples 'known identifier transport normalization'
end

RSpec.describe 'ActivityPub::Dereferencer transport normalization', type: :helper do
  let(:redirect_uri) { 'https://redirect.example/note' }
  let(:headers) { { 'Content-Type' => 'application/activity+json' } }
  let(:fetch_known_identifier) { ->(uri) { ActivityPub::Dereferencer.new(uri, permitted_origin: uri).object } }

  include_examples 'known identifier transport normalization'
end
