# frozen_string_literal: true

require 'rails_helper'

RSpec.describe ActivityPub::LdActivityCandidate do
  let!(:sender) { Fabricate(:account, domain: 'example.com', protocol: :activitypub, uri: 'https://example.com/alice') }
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
    expect(Account).not_to receive(:remote)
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

  it 'rejects a cryptographically valid but stale signature before looking up the key' do
    document = nil
    travel_to(3.days.ago) { document = signed }
    expect(ActivityPub::LinkedDataSignature.new(document).verify_account!).to eq sender
    expect(Account).not_to receive(:remote)
    expect(subject.call(document)).to be_nil
  end

  it 'accepts a recent legacy signature without an explicit expires field' do
    document = nil
    travel_to(47.hours.ago) { document = signed }
    expect(document['signature']).not_to have_key('expires')
    expect(subject.call(document).account).to eq sender
  end

  it 'rejects a valid signature with a creation time too far in the future' do
    document = nil
    travel_to(10.minutes.from_now) { document = signed }
    expect(Account).not_to receive(:remote)
    expect(subject.call(document)).to be_nil
  end

  it 'does not discover a key for an unknown actor' do
    document = signed
    sender.update!(uri: 'https://example.com/old-alice')
    expect(ActivityPub::FetchRemoteKeyService).not_to receive(:new)
    expect(subject.call(document)).to be_nil
  end

  it 'does not refresh an account with no cached public key' do
    document = signed
    sender.update!(public_key: '')
    expect(ActivityPub::FetchRemoteKeyService).not_to receive(:new)
    expect(subject.call(document)).to be_nil
  end

  it 'verifies against the cached public PEM rather than the account private key' do
    document = signed
    sender.update!(public_key: OpenSSL::PKey::RSA.new(2048).public_key.to_pem)
    expect(ActivityPub::FetchRemoteKeyService).not_to receive(:new)
    expect(subject.call(document)).to be_nil
  end

  it 'rejects a suspended domain without attempting key discovery' do
    document = signed
    Fabricate(:domain_block, domain: sender.domain, severity: :suspend)
    expect(ActivityPub::FetchRemoteKeyService).not_to receive(:new)
    expect(subject.call(document)).to be_nil
  end

  it 'rejects a non-ActivityPub account' do
    document = signed
    sender.update!(protocol: :ostatus)
    expect(ActivityPub::FetchRemoteKeyService).not_to receive(:new)
    expect(subject.call(document)).to be_nil
  end

  it 'rejects an actor mismatch even when the two accounts share a public key' do
    other = Fabricate(:account, domain: 'example.com', protocol: :activitypub, uri: 'https://example.com/other', public_key: sender.public_key)
    payload['actor'] = other.uri
    expect(ActivityPub::FetchRemoteKeyService).not_to receive(:new)
    expect(subject.call(signed)).to be_nil
  end

  it 'accepts an embedded Note update without dispatching it' do
    payload['type'] = 'Update'
    expect(ActivityPub::Activity).not_to receive(:factory)
    expect(subject.call(signed).activity['type']).to eq 'Update'
  end

  it 'rejects a relayed profile update even when its signature is valid' do
    payload['type'] = 'Update'
    payload['object'] = { 'id' => sender.uri, 'type' => 'Person', 'name' => 'New name' }
    document = signed
    expect(ActivityPub::LinkedDataSignature).not_to receive(:new)
    expect(subject.call(document)).to be_nil
  end

  it 'rejects an Update whose object would require dereferencing' do
    payload['type'] = 'Update'
    payload['object'] = sender.uri
    expect(subject.call(signed)).to be_nil
  end

  it 'rejects a relayed deletion of the signing account' do
    payload['type'] = 'Delete'
    payload['object'] = sender.uri
    expect(subject.call(signed)).to be_nil
  end

  it 'rejects a relayed Move' do
    payload['type'] = 'Move'
    payload['object'] = sender.uri
    payload['target'] = 'https://other.example/alice'
    expect(subject.call(signed)).to be_nil
  end
end
