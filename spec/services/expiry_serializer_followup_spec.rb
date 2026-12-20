# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'ActivityPub expiry serializer follow-up', type: :service do
  let(:author) { Fabricate(:account, user: Fabricate(:user)) }
  let(:follower) do
    Fabricate(:account, protocol: :activitypub, domain: 'expiry.example',
                        uri: 'https://expiry.example/users/follower',
                        inbox_url: 'https://expiry.example/inbox')
  end

  it 'sends the recorded expiry time when manually expiring an unscheduled status' do
    status = Fabricate(:status, account: author, visibility: :public)
    follower.follow!(author)
    stub_request(:post, follower.inbox_url).to_return(status: 200)
    expect(status.status_expire).to be_nil

    travel_to(Time.current.change(usec: 0)) do
      RemoveStatusService.new.call(status, mark_expired: true)
    end

    retained = Status.unscoped.find(status.id)
    expect(retained.expired_at).to be_present
    expect(retained.deleted_at).to be_nil
    expect(Status.find_by(id: status.id)).to be_nil
    expect(a_request(:post, follower.inbox_url).with do |request|
      payload = Oj.load(request.body)
      payload['type'] == 'Delete' && payload['expiry'].present? && Time.iso8601(payload['expiry']) == retained.expired_at
    end).to have_been_made.once
  end

  context 'when serializing Undo Announce' do
    let(:original) { Fabricate(:status, visibility: :public) }
    let(:boost) { Fabricate(:status, account: author, reblog: original, visibility: :public) }

    def serialize_undo(expiry)
      ActiveModelSerializers::SerializableResource.new(
        boost,
        serializer: ActivityPub::UndoAnnounceSerializer,
        adapter: ActivityPub::Adapter,
        expiry: expiry
      ).as_json.with_indifferent_access
    end

    it 'accepts the timestamp supplied by RemoveStatusService and signs the Undo' do
      expires_at = Time.current.change(usec: 0)
      payload = serialize_undo(expires_at)

      expect(payload['type']).to eq 'Undo'
      expect(payload['expiry']).to eq expires_at.iso8601
      expect(payload.dig('object', 'type')).to eq 'Announce'
      expect(Array(payload['@context'])).to include(hash_including('expiry' => 'fedibird:expiry', 'fedibird' => 'http://fedibird.com/ns#'))
      signed = ActivityPub::LinkedDataSignature.new(payload).sign!(author)
      expect(signed.dig('signature', 'signatureValue')).to be_present
    end

    it 'preserves normal Undo Announce without an expiry value' do
      payload = serialize_undo(nil)
      expect(payload['type']).to eq 'Undo'
      expect(payload).not_to have_key('expiry')
      expect(payload.dig('object', 'type')).to eq 'Announce'
      signed = ActivityPub::LinkedDataSignature.new(payload).sign!(author)
      expect(signed.dig('signature', 'signatureValue')).to be_present
    end
  end
end
