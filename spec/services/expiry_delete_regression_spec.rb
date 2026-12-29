# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'ActivityPub expiry Delete regression', type: :service do
  let(:expires_at) { 1.minute.ago.change(usec: 0) }

  context 'when sending a Delete' do
    let(:author) { Fabricate(:account, user: Fabricate(:user)) }
    let(:status) { Fabricate(:status, account: author, visibility: :public) }

    def serialize_delete(expiry)
      ActiveModelSerializers::SerializableResource.new(
        status,
        serializer: ActivityPub::DeleteSerializer,
        adapter: ActivityPub::Adapter,
        expiry: expiry
      ).as_json.with_indifferent_access
    end

    it 'declares the expiry predicate and signs a mark-expired Delete' do
      payload = serialize_delete(expires_at)
      expect(payload['type']).to eq 'Delete'
      expect(payload['expiry']).to eq expires_at.iso8601
      expect(Array(payload['@context'])).to include(hash_including('expiry' => 'fedibird:expiry', 'fedibird' => 'http://fedibird.com/ns#'))

      signed = ActivityPub::LinkedDataSignature.new(payload).sign!(author)
      expect(signed.dig('signature', 'signatureValue')).to be_present
    end

    it 'still signs a normal Delete without an expiry attribute' do
      payload = serialize_delete(nil)
      expect(payload).not_to have_key('expiry')
      signed = ActivityPub::LinkedDataSignature.new(payload).sign!(author)
      expect(signed.dig('signature', 'signatureValue')).to be_present
    end

    it 'finishes an overdue mark job and sends a Delete to a remote follower' do
      follower = Fabricate(:account, protocol: :activitypub, domain: 'expiry.example', inbox_url: 'https://expiry.example/inbox')
      follower.follow!(author)
      stub_request(:post, follower.inbox_url).to_return(status: 200)
      StatusExpire.create!(status: status, expires_at: expires_at, action: :mark)

      ExpiredStatusWorker.new.perform(status.id)

      expect(Status.find_by(id: status.id)).to be_nil
      expect(Status.unscoped.find(status.id).expired_at).to eq expires_at
      expect(Status.unscoped.find(status.id).deleted_at).to be_nil
      expect(StatusExpire.exists?(status_id: status.id)).to be false
      expect(a_request(:post, follower.inbox_url).with do |request|
        json = Oj.load(request.body)
        json['type'] == 'Delete' && json['expiry'] == expires_at.iso8601
      end).to have_been_made.once
    end
  end

  it 'does not invalidate the cache if an unscheduled expiry rolls back' do
    status = Fabricate(:status)
    key = "statuses/#{status.id}"
    allow(Rails.cache).to receive(:delete).and_call_original

    Status.transaction do
      status.update!(expired_at: expires_at)
      raise ActiveRecord::Rollback
    end

    expect(status.reload.expired_at).to be_nil
    expect(Rails.cache).not_to have_received(:delete).with(key)
  end

  context 'when receiving a directly authenticated Delete' do
    let(:sender) { Fabricate(:account, domain: 'expiry.example', protocol: :activitypub, uri: 'https://expiry.example/users/author') }
    let(:status) { Fabricate(:status, account: sender, uri: 'https://expiry.example/users/author/statuses/1') }
    let(:payload) do
      {
        '@context' => ['https://www.w3.org/ns/activitystreams', { 'fedibird' => 'http://fedibird.com/ns#', 'expiry' => 'fedibird:expiry' }],
        'id' => "#{status.uri}#delete",
        'type' => 'Delete',
        'actor' => sender.uri,
        'object' => { 'id' => status.uri, 'type' => 'Tombstone' },
      }
    end

    %w(expiry _:expiry).each do |field|
      it "marks rather than destroys a status with #{field}" do
        expect(StatusStat.exists?(status_id: status.id)).to be false
        allow(Rails.cache).to receive(:delete).and_call_original

        ActivityPub::ProcessCollectionService.new.call(Oj.dump(payload.merge(field => expires_at.iso8601)), sender)

        retained = Status.unscoped.find(status.id)
        expect(retained.expired_at).to be_present
        expect(retained.deleted_at).to be_nil
        expect(Status.find_by(id: status.id)).to be_nil
        expect(StatusStat.exists?(status_id: status.id)).to be false
        expect(Rails.cache).to have_received(:delete).with("statuses/#{status.id}").at_least(:once)
      end
    end

    it 'preserves existing counters when invalidating the cache on expiry' do
      stat = StatusStat.create!(status: status, favourites_count: 3, updated_at: 1.hour.ago)
      previous_updated_at = stat.updated_at

      ActivityPub::ProcessCollectionService.new.call(Oj.dump(payload.merge('expiry' => expires_at.iso8601)), sender)

      expect(Status.unscoped.find(status.id).expired_at).to be_present
      expect(stat.reload.favourites_count).to eq 3
      expect(stat.updated_at).to be > previous_updated_at
    end

    it 'finishes a scheduled expiry even when its stats row is missing' do
      StatusExpire.create!(status: status, expires_at: expires_at, action: :mark)
      StatusStat.where(status_id: status.id).delete_all
      allow(Rails.cache).to receive(:delete).and_call_original

      ExpiredStatusWorker.new.perform(status.id)

      expect(Status.unscoped.find(status.id).expired_at).to eq expires_at
      expect(StatusExpire.exists?(status_id: status.id)).to be false
      expect(StatusStat.exists?(status_id: status.id)).to be false
      expect(Rails.cache).to have_received(:delete).with("statuses/#{status.id}").once
    end

    it 'still processes a normal Delete as deletion' do
      ActivityPub::ProcessCollectionService.new.call(Oj.dump(payload), sender)
      expect(Status.find_by(id: status.id)).to be_nil
      expect(Status.unscoped.find_by(id: status.id)).to be_nil
    end

    it 'does not accept a Delete from an unrelated HTTP-authenticated actor' do
      other = Fabricate(:account, domain: 'other.example', protocol: :activitypub, uri: 'https://other.example/users/other')
      ActivityPub::ProcessCollectionService.new.call(Oj.dump(payload.merge('expiry' => expires_at.iso8601)), other)
      expect(Status.find(status.id).expired_at).to be_nil
    end
  end
end
