# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'ActivityPub expiry Delete arrival order', type: :service do
  let(:sender) do
    Fabricate(:account, username: 'expiry_order_author', domain: 'expiry.example',
                        protocol: :activitypub, uri: 'https://expiry.example/users/author',
                        inbox_url: 'https://expiry.example/users/author/inbox')
  end
  let(:recipient) { Fabricate(:account) }
  let(:uri) { 'https://expiry.example/notes/arrival-order' }
  let(:context) { ['https://www.w3.org/ns/activitystreams', { 'fedibird' => 'http://fedibird.com/ns#', 'expiry' => 'fedibird:expiry' }] }
  let(:expires_at) { 1.minute.ago.iso8601 }

  around { |example| Sidekiq::Testing.fake! { example.run } }

  def create_payload
    {
      '@context' => context,
      'id' => "#{uri}/activity",
      'type' => 'Create',
      'actor' => sender.uri,
      'to' => [ActivityPub::TagManager::COLLECTIONS[:public]],
      'object' => {
        'id' => uri,
        'type' => 'Note',
        'attributedTo' => sender.uri,
        'content' => 'A note with no original expiry hint',
        'published' => Time.current.utc.iso8601,
        'to' => [ActivityPub::TagManager::COLLECTIONS[:public]],
      },
    }
  end

  def delete_payload(field = 'expiry', actor: sender, target: uri)
    payload = {
      '@context' => context,
      'id' => "#{uri}#delete",
      'type' => 'Delete',
      'actor' => actor.uri,
      'object' => { 'id' => target, 'type' => 'Tombstone' },
    }
    payload[field] = expires_at if field
    payload
  end

  def deliver(payload, actor: sender, delivered_to: recipient)
    ActivityPub::ProcessCollectionService.new.call(Oj.dump(payload), actor, delivered_to_account_id: delivered_to.id)
  end

  def stored
    Status.unscoped.find_by(uri: uri, account: sender)
  end

  def expect_no_new_distribution
    expect(DistributionWorker).not_to receive(:perform_async)
    expect(PriorityDistributionWorker).not_to receive(:perform_async)
    expect(FeedInsertWorker).not_to receive(:perform_async)
    expect(PriorityFeedInsertWorker).not_to receive(:perform_async)
    expect(NotifyService).not_to receive(:new)
  end

  %w(expiry _:expiry).each do |field|
    it "suppresses late Create with no expiry after an early #{field} Delete, durably and idempotently" do
      expect { deliver(delete_payload(field)) }.to change(RemoteStatusExpiryMarker, :count).by(1)
      expect { deliver(delete_payload(field)) }.not_to change(RemoteStatusExpiryMarker, :count)
      expect(Tombstone.exists?(uri: uri)).to be false
      expect(RemoteStatusExpiryMarker.recorded?(sender, uri)).to be true

      # No dependence on the ordinary six-hour Redis delete marker.
      redis.del("delete_upon_arrival:#{sender.id}:#{uri}")
      expect_no_new_distribution
      late_create = create_payload
      deliver(late_create)
      travel 7.hours do
        deliver(late_create)
        expect(ActivityPub::Activity::Create.new(late_create, sender, delivery: false).perform).to be_nil
      end
      expect(stored).to be_nil
    end

    it "keeps a status expired when the original Create is resent after #{field} Delete" do
      deliver(create_payload)
      original = stored
      expect(original).to be_present

      deliver(delete_payload(field))
      expired_at = original.reload.expired_at
      expect(expired_at).to be_present
      expect(original.deleted_at).to be_nil

      # A delivery to a new recipient must not add a mention, notify, or
      # reinsert a retained expired status in any feed.
      late_recipient = Fabricate(:account)
      expect_no_new_distribution
      expect { deliver(create_payload, delivered_to: late_recipient) }.not_to change { original.mentions.count }
      expect(stored.id).to eq(original.id)
      expect(stored.expired_at).to eq(expired_at)
      expect(Status.find_by(id: original.id)).to be_nil
      expect(RemoteStatusExpiryMarker.recorded?(sender, uri)).to be false
    end
  end

  it 'still accepts a new audience delivery of an active status' do
    deliver(create_payload)
    original = stored
    late_recipient = Fabricate(:account)
    late_recipient.follow!(sender)

    expect { deliver(create_payload, delivered_to: late_recipient) }.to change { original.mentions.where(account: late_recipient).count }.from(0).to(1)
    expect(stored.id).to eq(original.id)
    expect(stored.expired_at).to be_nil
  end

  it 'does not apply an early marker from another authenticated actor on the same host' do
    other = Fabricate(:account, username: 'expiry_order_other', domain: sender.domain,
                                 protocol: :activitypub, uri: 'https://expiry.example/users/other')
    deliver(delete_payload(actor: other), actor: other)

    expect(RemoteStatusExpiryMarker.recorded?(other, uri)).to be true
    expect(RemoteStatusExpiryMarker.recorded?(sender, uri)).to be false
    expect(Tombstone.exists?(uri: uri)).to be false
    deliver(create_payload)
    expect(stored).to be_present
    expect(stored.expired_at).to be_nil
  end

  it 'does not expire an existing Note owned by a different authenticated actor on the same host' do
    deliver(create_payload)
    other = Fabricate(:account, username: 'expiry_order_other', domain: sender.domain,
                                 protocol: :activitypub, uri: 'https://expiry.example/users/other')
    deliver(delete_payload(actor: other), actor: other)

    expect(stored.expired_at).to be_nil
    expect(RemoteStatusExpiryMarker.recorded?(sender, uri)).to be false
  end

  it 'does not record an expiry for a mismatched HTTP-authenticated actor' do
    other = Fabricate(:account, domain: 'other.example', protocol: :activitypub, uri: 'https://other.example/users/other')
    expect { deliver(delete_payload, actor: other) }.not_to change(RemoteStatusExpiryMarker, :count)
    deliver(create_payload)
    expect(stored.expired_at).to be_nil
  end

  it 'does not record an expiry for an unknown object on a different host' do
    expect { deliver(delete_payload(target: 'https://other.example/notes/1')) }.not_to change(RemoteStatusExpiryMarker, :count)
  end

  it 'keeps normal Delete-before-Create suppression separate' do
    expect { deliver(delete_payload(nil)) }.not_to change(RemoteStatusExpiryMarker, :count)
    expect(Tombstone.exists?(uri: uri, account: sender)).to be true
    deliver(create_payload)
    expect(stored).to be_nil
  end

  it 'still deletes a retained expired status on a later normal Delete' do
    deliver(create_payload)
    original = stored
    deliver(delete_payload)
    expect(original.reload.expired_at).to be_present

    deliver(delete_payload(nil))
    expect(Status.unscoped.find_by(id: original.id)).to be_nil
    expect(Tombstone.exists?(uri: uri, account: sender)).to be true
  end

  it 'shares the Create lock so a contending expiry is retried after Create' do
    creator = ActivityPub::Activity::Create.new(create_payload, sender, delivery: true, delivered_to_account_id: recipient.id)

    creator.with_redis_lock("create:#{uri}") do
      expect { deliver(delete_payload) }.to raise_error(Mastodon::RaceConditionError)
      expect(RemoteStatusExpiryMarker.recorded?(sender, uri)).to be false
    end

    creator.perform
    expect(stored).to be_present
    deliver(delete_payload)
    expect(stored.expired_at).to be_present
    expect(stored.deleted_at).to be_nil
  end

  context 'with an object id containing a fragment' do
    let(:uri) { 'https://expiry.example/users/author#note' }

    it 'recognizes the exact retained expired URI on replay' do
      original = Fabricate(:status, account: sender, uri: uri)
      deliver(delete_payload)
      expect(original.reload.expired_at).to be_present

      expect_no_new_distribution
      deliver(create_payload)
      expect(stored.id).to eq(original.id)
      expect(stored.expired_at).to eq(original.expired_at)
    end
  end

  it 'does not replay mentions or delivery for an expired empty-audience note' do
    payload = create_payload
    payload['to'] = []
    payload['cc'] = []
    payload['object']['to'] = []
    payload['object']['cc'] = []

    deliver(payload)
    original = stored
    expect(original.visibility).to eq 'limited'
    expect(original.mentions.find_by(account: recipient)).to be_silent

    deliver(delete_payload)
    expect(original.reload.expired_at).to be_present

    late_recipient = Fabricate(:account)
    expect_no_new_distribution
    expect { deliver(payload, delivered_to: late_recipient) }.not_to change { original.mentions.count }
    expect(stored.id).to eq original.id
    expect(stored.visibility).to eq 'limited'
    expect(stored.expired_at).to eq original.expired_at
    expect(original.mentions.where(account: late_recipient)).to be_empty
  end

  it 'recognizes a retained expired status through its legacy atomUri' do
    atom_uri = 'tag:expiry.example,2026-12-09:note:1'
    original = Fabricate(:status, account: sender, uri: atom_uri)
    delete = delete_payload
    delete['object']['atomUri'] = atom_uri
    deliver(delete)
    expect(original.reload.expired_at).to be_present

    create = create_payload
    create['object']['atomUri'] = atom_uri
    expect_no_new_distribution
    deliver(create)
    expect(stored).to be_nil
    expect(original.reload.expired_at).to be_present
  end
end
