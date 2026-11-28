# frozen_string_literal: true

require 'rails_helper'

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
