require 'rails_helper'

RSpec.describe ActivityPub::ProcessCollectionService, type: :service do
  let(:actor) { Fabricate(:account, domain: 'example.com', uri: 'http://example.com/account') }

  let(:payload) do
    {
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: 'foo',
      type: 'Create',
      actor: ActivityPub::TagManager.instance.uri_for(actor),
      object: {
        id: 'bar',
        type: 'Note',
        content: 'Lorem ipsum',
      },
    }
  end

  let(:json) { Oj.dump(payload) }

  subject { described_class.new }

  describe '#call' do
    context 'when actor is suspended' do
      before do
        actor.suspend!(origin: :remote)
      end

      %w(Accept Add Announce Block Create Flag Follow Like Move Remove).each do |activity_type|
        context "with #{activity_type} activity" do
          let(:payload) do
            {
              '@context': 'https://www.w3.org/ns/activitystreams',
              id: 'foo',
              type: activity_type,
              actor: ActivityPub::TagManager.instance.uri_for(actor),
            }
          end

          it 'does not process payload' do
            expect(ActivityPub::Activity).not_to receive(:factory)
            subject.call(json, actor)
          end
        end
      end

      %w(Delete Reject Undo Update).each do |activity_type|
        context "with #{activity_type} activity" do
          let(:payload) do
            {
              '@context': 'https://www.w3.org/ns/activitystreams',
              id: 'foo',
              type: activity_type,
              actor: ActivityPub::TagManager.instance.uri_for(actor),
            }
          end

          it 'processes the payload' do
            expect(ActivityPub::Activity).to receive(:factory)
            subject.call(json, actor)
          end
        end
      end
    end

    context 'when actor differs from sender' do
      let(:forwarder) { Fabricate(:account, domain: 'example.com', uri: 'http://example.com/other_account') }

      before do
        expect(ActivityPub::LinkedDataSignature).not_to receive(:new)
        expect(ActivityPub::Activity).not_to receive(:factory)
      end

      it 'does not process payload if no signature exists' do
        subject.call(json, forwarder)
      end

      it 'does not process payload with an embedded signature during containment' do
        payload['signature'] = { 'type' => 'RsaSignature2017' }
        subject.call(json, forwarder)
      end
    end

    context 'when actor matches sender' do
      it 'processes a directly authenticated activity without an embedded signature' do
        expect(ActivityPub::Activity).to receive(:factory).with(hash_including('type' => 'Create', 'actor' => actor.uri), actor, hash_including(delivery: true))
        subject.call(json, actor)
      end

      it 'strips an unverified embedded signature before dispatch' do
        payload['signature'] = { 'type' => 'RsaSignature2017' }

        expect(ActivityPub::LinkedDataSignature).not_to receive(:new)
        expect(ActivityPub::Activity).to receive(:factory) do |item, account, **options|
          expect(item).not_to have_key('signature')
          expect(item['actor']).to eq actor.uri
          expect(account).to eq actor
          expect(options[:delivery]).to be true
          nil
        end

        subject.call(json, actor)
      end

      it 'accepts an actor object with the authenticated actor URI' do
        payload[:actor] = { 'id' => actor.uri }

        expect(ActivityPub::Activity).to receive(:factory)
        subject.call(json, actor)
      end

      it 'rejects a missing actor' do
        payload.delete(:actor)

        expect(ActivityPub::Activity).not_to receive(:factory)
        subject.call(json, actor)
      end

      it 'rejects an array-wrapped activity' do
        expect(ActivityPub::Activity).not_to receive(:factory)
        subject.call(Oj.dump([payload]), actor)
      end
    end

    context 'when receiving a collection' do
      let(:collection) do
        {
          '@context' => 'https://www.w3.org/ns/activitystreams',
          'type' => 'OrderedCollection',
          'orderedItems' => [payload.stringify_keys.merge('signature' => { 'type' => 'RsaSignature2017' }), payload.stringify_keys.merge('actor' => 'https://other.example/actor'), payload.stringify_keys.without('actor'), 'invalid item'],
        }
      end

      it 'only dispatches items belonging to the HTTP-authenticated actor' do
        expect(ActivityPub::LinkedDataSignature).not_to receive(:new)
        expect(ActivityPub::Activity).to receive(:factory).once do |item, account, **options|
          expect(item['actor']).to eq actor.uri
          expect(item).not_to have_key('signature')
          expect(account).to eq actor
          expect(options[:delivery]).to be true
          nil
        end

        subject.call(Oj.dump(collection), actor)
      end
    end
  end
end
