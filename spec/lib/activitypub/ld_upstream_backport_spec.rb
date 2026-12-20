# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'Upstream LD signature hardening' do
  include JsonLdHelper

  let(:sender) { Fabricate(:account, domain: 'example.com', protocol: :activitypub, uri: 'https://example.com/alice') }
  let(:context) { 'https://www.w3.org/ns/activitystreams' }
  let(:note) { { '@context' => context, 'id' => 'https://example.com/notes/1', 'type' => 'Note', 'content' => 'Hello' } }

  before do
    stub_jsonld_contexts!
  end

  describe 'safe RDF conversion' do
    it 'preserves normalization for valid data in both conversion modes' do
      legacy = RDF::Graph.new << JSON::LD::API.toRdf(note, documentLoader: method(:load_jsonld_context), safe: false)
      expect(canonicalize(note)).to eq legacy.dump(:normalize)
    end

    it 'rejects an invalid IRI in safe mode' do
      invalid = note.merge('id' => 'https://example.com/invalid path')
      expect { canonicalize(invalid) }.to raise_error(JSON::LD::JsonLdError)
    end

    it 'rejects an invalid language tag in safe mode' do
      invalid = note.merge('contentMap' => { 'en_US' => 'Hello' })
      expect { canonicalize(invalid) }.to raise_error(JSON::LD::JsonLdError)
    end

    it 'calls the flattened-document validator before yielding statements' do
      validator = ->(_document) { raise JsonLdHelper::InvalidLdDocument, 'limit' }
      expect do
        JSON::LD::API.toRdf(note, documentLoader: method(:load_jsonld_context), safe: true, validate_flattened: validator) do |_statement|
          raise 'Statement yielded before validation'
        end
      end.to raise_error(JsonLdHelper::InvalidLdDocument, 'limit')
    end

    it 'also calls the flattened-document validator in non-block form' do
      validator = ->(_document) { raise JsonLdHelper::InvalidLdDocument, 'limit' }
      expect { JSON::LD::API.toRdf(note, documentLoader: method(:load_jsonld_context), safe: true, validate_flattened: validator) }.to raise_error(JsonLdHelper::InvalidLdDocument, 'limit')
    end
  end

  describe '#ambiguous_jsonld_structure?' do
    it 'allows references to a single described node' do
      document = { 'object' => [{ 'id' => note['id'] }, note.without('@context')] }
      expect(ambiguous_jsonld_structure?(document)).to be false
    end

    it 'rejects multiple descriptions of the same node' do
      document = { 'object' => [note.without('@context'), { '@id' => note['id'], 'summary' => 'Summary' }] }
      expect(ambiguous_jsonld_structure?(document)).to be true
    end

    it 'rejects expanded typed values under known terms' do
      document = { 'sensitive' => { '@value' => 'false', '@type' => 'http://www.w3.org/2001/XMLSchema#boolean' } }
      expect(ambiguous_jsonld_structure?(document)).to be true
    end

    it 'allows language-tagged strings' do
      expect(ambiguous_jsonld_structure?({ 'content' => { '@value' => 'こんにちは', '@language' => 'ja' } })).to be false
    end

    it 'allows a typed value under an expanded extension IRI' do
      document = { 'https://example.com/ns#extension' => { '@value' => 'false', '@type' => 'http://www.w3.org/2001/XMLSchema#boolean' } }
      expect(ambiguous_jsonld_structure?(document)).to be false
    end

    it 'rejects ambiguous shapes under a Fedibird compact term' do
      document = { 'copyPermission' => { '@value' => 'example', '@type' => 'http://www.w3.org/2001/XMLSchema#string' } }
      expect(ambiguous_jsonld_structure?(document)).to be true
    end
  end

  describe 'LD verification' do
    it 'rejects repeated descriptions before key discovery' do
      payload = note.merge('tag' => [
                             { 'id' => 'https://example.com/tags/1', 'name' => 'Tag' },
                             { 'id' => 'https://example.com/tags/1', 'type' => 'Object' },
                           ])
      signed = ActivityPub::LinkedDataSignature.new(payload).sign!(sender)
      expect(ActivityPub::TagManager.instance).not_to receive(:uri_to_resource)
      expect(ActivityPub::LinkedDataSignature.new(signed).verify_account!).to be_nil
    end

    it 'rejects typed boolean objects before key discovery' do
      # sensitive is a Mastodon extension term, not defined by the AS context alone.
      payload = note.merge(
        '@context' => full_context,
        'sensitive' => { '@value' => 'false', '@type' => 'http://www.w3.org/2001/XMLSchema#boolean' }
      )
      signed = ActivityPub::LinkedDataSignature.new(payload).sign!(sender)
      expect(ActivityPub::TagManager.instance).not_to receive(:uri_to_resource)
      expect(ActivityPub::LinkedDataSignature.new(signed).verify_account!).to be_nil
    end

    it 'still signs and verifies a normal document' do
      signed = ActivityPub::LinkedDataSignature.new(note).sign!(sender)
      expect(ActivityPub::LinkedDataSignature.new(signed).verify_account!).to eq sender
    end

    it 'accepts a normally signed Note with extension terms at the candidate boundary' do
      payload = {
        '@context' => full_context,
        'id' => 'https://example.com/activities/1',
        'type' => 'Create',
        'actor' => sender.uri,
        'object' => note.without('@context').merge(
          'attributedTo' => sender.uri,
          'sensitive' => false,
          'quoteUri' => 'https://example.com/notes/2',
          'tag' => [{ 'type' => 'Hashtag', 'name' => '#hello', 'href' => 'https://example.com/tags/hello' }]
        ),
      }
      signed = ActivityPub::LinkedDataSignature.new(payload).sign!(sender)
      candidate = ActivityPub::LdActivityCandidate.new.call(signed)
      expect(candidate&.account).to eq sender
      expect(candidate.activity.fetch('object')).to include('content' => 'Hello', 'quoteUri' => 'https://example.com/notes/2')
      expect(candidate.activity).not_to have_key('signature')
    end
  end
end
