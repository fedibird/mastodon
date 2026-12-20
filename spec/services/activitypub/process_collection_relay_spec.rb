# frozen_string_literal: true

require 'rails_helper'

RSpec.describe ActivityPub::ProcessCollectionService, type: :service do
  let(:public_uri) { 'https://www.w3.org/ns/activitystreams#Public' }
  let(:actor_key) { OpenSSL::PKey::RSA.new(2048) }
  let!(:actor) { Fabricate(:account, domain: 'example.com', protocol: :activitypub, uri: 'https://example.com/actor', public_key: actor_key.public_key.to_pem, private_key: actor_key.to_pem) }
  let!(:forwarder) { Fabricate(:account, domain: 'relay.example', protocol: :activitypub, uri: 'https://relay.example/actor') }
  let(:payload) do
    {
      '@context' => 'https://www.w3.org/ns/activitystreams',
      'id' => 'https://example.com/activities/1',
      'type' => 'Create',
      'actor' => actor.uri,
      'to' => [public_uri],
      'object' => {
        'id' => 'https://example.com/notes/1',
        'type' => 'Note',
        'attributedTo' => actor.uri,
        'to' => [public_uri],
        'content' => 'Hello from the actor',
      },
    }
  end
  let(:signed) { ActivityPub::LinkedDataSignature.new(payload).sign!(actor) }

  def deliver(document, sender = forwarder, **options)
    subject.call(Oj.dump(document), sender, **options)
  end

  it 'leaves the review gate disabled in the shipped service' do
    expect(described_class::RELAYED_LD_DELIVERY_ENABLED).to be false
    document = signed
    expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
    expect(ActivityPub::Activity).not_to receive(:factory)
    expect(deliver(document)).to be_nil
  end

  context 'when testing the gated relay dispatch path' do
    before do
      stub_const('ActivityPub::ProcessCollectionService::RELAYED_LD_DELIVERY_ENABLED', true)
    end

    it 'dispatches a verified Create as its actor, retaining the HTTP sender separately' do
      document = signed
      activity = instance_double(ActivityPub::Activity, perform: :processed)
      expect(ActivityPub::Activity).to receive(:factory).once do |item, account, **options|
        expect(account).to eq(actor)
        expect(item).to include('id' => payload['id'], 'actor' => actor.uri, 'type' => 'Create')
        expect(item.fetch('object').fetch('content')).to eq('Hello from the actor')
        expect(item).not_to have_key('signature')
        expect(options).to include(relayed_through_account: forwarder, delivery: true, override_timestamps: true)
        activity
      end
      expect(deliver(document, forwarder, override_timestamps: true)).to eq([:processed])
    end

    it 'continues to accept a directly authenticated Announce through the actual activity handler' do
      original_status = Fabricate(:status, visibility: :public)
      payload.merge!('type' => 'Announce', 'object' => ActivityPub::TagManager.instance.uri_for(original_status), 'published' => Time.now.utc.iso8601)
      document = signed
      expect { deliver(document, actor, override_timestamps: true) }.to change { Status.where(account: actor, reblog_of_id: original_status.id).count }.by(1)
      expect(actor.statuses.find_by(reblog_of_id: original_status.id).uri).to eq(payload['id'])
    end

    it 'keeps a valid relayed Announce disabled pending durable cancellation handling' do
      original_status = Fabricate(:status, visibility: :public)
      payload.merge!('type' => 'Announce', 'object' => ActivityPub::TagManager.instance.uri_for(original_status), 'published' => Time.now.utc.iso8601)
      document = signed
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect { deliver(document) }.not_to change { Status.where(account: actor, reblog_of_id: original_status.id).count }
    end

    it 'does not restore an undone boost through the relay and still accepts a new direct boost' do
      original_status = Fabricate(:status, visibility: :public)
      payload.merge!('type' => 'Announce', 'object' => ActivityPub::TagManager.instance.uri_for(original_status), 'published' => Time.now.utc.iso8601)
      document = signed
      boosts = -> { Status.where(account: actor, reblog_of_id: original_status.id).count }
      expect { deliver(document, actor, override_timestamps: true) }.to change(&boosts).from(0).to(1)

      undo = payload.merge('id' => 'https://example.com/activities/undo-1', 'type' => 'Undo', 'object' => payload.deep_dup)
      expect { deliver(undo, actor) }.to change(&boosts).from(1).to(0)
      expect { deliver(document) }.not_to change(&boosts)

      new_boost = payload.merge('id' => 'https://example.com/activities/2')
      expect { deliver(new_boost, actor, override_timestamps: true) }.to change(&boosts).from(0).to(1)
    end

    it 'does not recreate a previously deleted Note with a tombstone' do
      Fabricate(:account).follow!(actor)
      Tombstone.create!(uri: payload['object']['id'], account: actor)
      document = signed
      expect(ActivityPub::Activity).to receive(:factory).and_call_original
      expect { deliver(document, forwarder, override_timestamps: true) }.not_to change { actor.statuses.count }
    end

    it 'accepts a scalar public audience and a singleton cc through compaction' do
      payload['to'] = public_uri
      payload['object']['to'] = public_uri
      payload['cc'] = ['https://example.com/followers']
      payload['object']['cc'] = 'https://example.com/followers'
      document = signed
      expect(ActivityPub::Activity).to receive(:factory).once.and_return(nil)
      deliver(document)
    end

    it 'rejects an ambiguous content value even when the document is signed' do
      payload['object']['content'] = ['First text', 'Second text']
      document = signed
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects a relayed Note with fields outside the reviewed vocabulary' do
      payload['object']['tag'] = [{ 'type' => 'Hashtag', 'name' => '#hello' }]
      document = signed
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects an inline extension context before admission' do
      payload['@context'] = [payload['@context'], { 'custom' => 'https://example.com/ns#custom' }]
      document = signed
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects multiple recipient entries in the restricted relay profile' do
      payload['to'] = [public_uri, actor.uri]
      document = signed
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'preserves directly authenticated deliveries outside the restricted relay profile' do
      payload['object']['tag'] = [{ 'type' => 'Hashtag', 'name' => '#hello' }]
      document = signed
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).to receive(:factory).once do |item, account, **_options|
        expect(account).to eq(actor)
        expect(item['object']['tag']).to eq(payload['object']['tag'])
        expect(item).not_to have_key('signature')
        nil
      end
      deliver(document, actor)
    end

    it 'does not dispatch a candidate with different application-level content' do
      document = signed
      changed = payload.deep_dup
      changed['object']['content'] = 'Different text'
      result = ActivityPub::LdActivityCandidate::Result.new(account: actor, activity: changed)
      allow_any_instance_of(ActivityPub::LdActivityCandidate).to receive(:call).and_return(result)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'does not enter LD admission for a directly authenticated activity' do
      document = signed
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).to receive(:factory).once do |item, account, **options|
        expect(account).to eq(actor)
        expect(item).not_to have_key('signature')
        expect(options).not_to have_key(:relayed_through_account)
        nil
      end
      deliver(document, actor)
    end

    it 'rejects a missing signature without dispatching' do
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(payload)).to be_nil
    end

    it 'rejects an invalid signature without dispatching' do
      document = signed
      document['signature']['signatureValue'] = Base64.strict_encode64('invalid')
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects a signature by a different actor without dispatching' do
      document = ActivityPub::LinkedDataSignature.new(payload).sign!(forwarder)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects an unsupported JSON-LD structure without dispatching' do
      document = signed.merge('@included' => [])
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'does not use LD admission for a collection item with a different actor' do
      document = { '@context' => payload['@context'], 'type' => 'OrderedCollection', 'orderedItems' => [signed] }
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to eq([])
    end

    it 'rejects a suspended HTTP sender before admission' do
      document = signed
      forwarder.suspend!(origin: :remote)
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects a suspended signing actor without dispatching' do
      document = signed
      actor.suspend!(origin: :remote)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects a blocked HTTP sender domain before admission' do
      document = signed
      Fabricate(:domain_block, domain: forwarder.domain, severity: :suspend)
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects account updates without attempting LD admission' do
      payload.merge!('type' => 'Update', 'object' => { 'id' => actor.uri, 'type' => 'Person', 'name' => 'New name' })
      document = signed
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect { deliver(document) }.not_to change { actor.reload.display_name }
    end

    it 'rejects Follow even if signed' do
      payload.merge!('type' => 'Follow', 'object' => forwarder.uri)
      document = signed
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects an activity identifier on a different origin before admission' do
      payload['id'] = 'https://example.com:444/activities/1'
      document = signed
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects a Note identifier on a different origin before admission' do
      payload['object']['id'] = 'https://other.example/notes/1'
      document = signed
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects an embedded Note attributed to another actor' do
      payload['object']['attributedTo'] = forwarder.uri
      document = signed
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects a Note whose audience is not public' do
      payload['object']['to'] = [actor.uri]
      document = signed
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects an Announce containing an embedded object' do
      payload['type'] = 'Announce'
      document = signed
      expect(ActivityPub::LdActivityCandidate).not_to receive(:new)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects a candidate whose actor is inconsistent with the returned account' do
      document = signed
      result = ActivityPub::LdActivityCandidate::Result.new(account: forwarder, activity: payload)
      allow_any_instance_of(ActivityPub::LdActivityCandidate).to receive(:call).and_return(result)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end

    it 'rejects a candidate whose object identity differs from the input' do
      document = signed
      changed = payload.deep_dup
      changed['object']['id'] = 'https://example.com/notes/2'
      result = ActivityPub::LdActivityCandidate::Result.new(account: actor, activity: changed)
      allow_any_instance_of(ActivityPub::LdActivityCandidate).to receive(:call).and_return(result)
      expect(ActivityPub::Activity).not_to receive(:factory)
      expect(deliver(document)).to be_nil
    end
  end
end
