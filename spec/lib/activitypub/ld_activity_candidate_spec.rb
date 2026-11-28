# frozen_string_literal: true

require 'rails_helper'

RSpec.describe ActivityPub::LdActivityCandidate do
  let!(:sender) { Fabricate(:account, domain: 'example.com', uri: 'https://example.com/alice') }
  let(:payload) do
    {
      '@context' => 'https://www.w3.org/ns/activitystreams',
      'id' => 'https://example.com/activities/1',
      'type' => 'Create',
      'actor' => sender.uri,
      'object' => {
        'id' => 'https://example.com/notes/1',
        'type' => 'Note',
        'attributedTo' => sender.uri,
        'content' => 'Hello world',
      },
    }
  end
  let(:signed) { ActivityPub::LinkedDataSignature.new(payload).sign!(sender) }

  before do
    stub_jsonld_contexts!
  end

  it 'returns the compacted activity and matching remote signer without a forwarding signature' do
    original = signed.deep_dup
    expect(ActivityPub::Activity).not_to receive(:factory)
    result = subject.call(signed)
    expect(result.account).to eq sender
    expect(result.activity).to include('id' => payload['id'], 'actor' => sender.uri, 'type' => 'Create')
    expect(result.activity.fetch('object').fetch('content')).to eq 'Hello world'
    expect(result.activity).not_to have_key('signature')
    expect(signed).to eq original
  end

  it 'accepts a signed Announce with an object URI' do
    payload.merge!('type' => 'Announce', 'object' => 'https://other.example/notes/1')
    result = subject.call(signed)
    expect(result.account).to eq sender
    expect(result.activity).to include('type' => 'Announce', 'object' => payload['object'])
  end

  it 'accepts a signed actor reference object' do
    payload['actor'] = { 'id' => sender.uri }
    result = subject.call(signed)
    expect(result.account).to eq sender
  end

  it 'rejects an activity without an actor before key lookup' do
    document = signed.without('actor')
    expect(ActivityPub::LinkedDataSignature).not_to receive(:new)
    expect(subject.call(document)).to be_nil
  end

  it 'rejects an ambiguous root type before key lookup' do
    document = signed.merge('type' => %w(Create Announce))
    expect(ActivityPub::LinkedDataSignature).not_to receive(:new)
    expect(subject.call(document)).to be_nil
  end

  it 'rejects a collection in the LD admission path' do
    document = signed.merge('type' => 'OrderedCollection')
    expect(ActivityPub::LinkedDataSignature).not_to receive(:new)
    expect(subject.call(document)).to be_nil
  end

  it 'rejects unsupported JSON-LD structure before compaction' do
    document = signed.merge('@graph' => [])
    expect(subject).not_to receive(:compact)
    expect(subject.call(document)).to be_nil
  end

  it 'rejects a changed root identity after compaction' do
    document = signed
    allow(subject).to receive(:compact).and_return(document.merge('id' => 'https://example.com/activities/2'))
    expect(ActivityPub::LinkedDataSignature).not_to receive(:new)
    expect(subject.call(document)).to be_nil
  end

  it 'rejects a changed RDF document after compaction before key lookup' do
    document = signed
    allow(subject).to receive(:compact).and_return(document.merge('object' => payload['object'].merge('content' => 'Changed')))
    expect(ActivityPub::TagManager.instance).not_to receive(:uri_to_resource)
    expect(subject.call(document)).to be_nil
  end

  it 'rejects a valid signature when the signing account differs from the declared actor' do
    payload['actor'] = 'https://example.com/other'
    expect(subject.call(signed)).to be_nil
  end

  it 'rejects an invalid cryptographic signature' do
    document = signed
    document['signature']['signatureValue'] = Base64.strict_encode64('invalid')
    expect(subject.call(document)).to be_nil
  end
end
