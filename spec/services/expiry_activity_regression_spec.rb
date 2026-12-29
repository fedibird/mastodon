# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'ActivityPub expiry Create regression', type: :service do
  let(:author) { Fabricate(:account, user: Fabricate(:user)) }
  let(:expires_at) { 1.day.from_now.change(usec: 0) }
  let(:recipient) do
    Fabricate(:account, protocol: :activitypub, domain: 'recipient.example',
                        uri: 'https://recipient.example/users/recipient',
                        inbox_url: 'https://recipient.example/inbox')
  end
  let(:unrelated_follower) do
    Fabricate(:account, protocol: :activitypub, domain: 'follower.example',
                        uri: 'https://follower.example/users/follower',
                        inbox_url: 'https://follower.example/inbox')
  end

  def serialize_activity(status)
    ActiveModelSerializers::SerializableResource.new(
      ActivityPub::ActivityPresenter.from_status(status.reload),
      serializer: ActivityPub::ActivitySerializer,
      adapter: ActivityPub::Adapter,
      software: '(general)'
    ).as_json.with_indifferent_access
  end

  def expect_signed(payload)
    signed = ActivityPub::LinkedDataSignature.new(payload).sign!(author)
    expect(signed.dig('signature', 'signatureValue')).to be_present
  end

  context 'with a limited status and a URI object' do
    let(:status) { Fabricate(:status, account: author, visibility: :limited) }

    before do
      status.capability_tokens.create!
      status.mentions.create!(account: recipient, silent: true)
    end

    it 'declares the root expiry predicate and signs the Create' do
      StatusExpire.create!(status: status, expires_at: expires_at, action: :mark)

      payload = serialize_activity(status)
      expect(payload['type']).to eq 'Create'
      expect(payload['object']).to be_a(String)
      expect(payload['object']).to start_with('bear:')
      expect(payload['expiry']).to eq expires_at.iso8601
      expect(Array(payload['@context'])).to include(hash_including('expiry' => 'fedibird:expiry', 'fedibird' => 'http://fedibird.com/ns#'))
      expect_signed(payload)
    end

    it 'builds signed delivery jobs only for the limited audience' do
      StatusExpire.create!(status: status, expires_at: expires_at, action: :mark)
      unrelated_follower.follow!(author)
      jobs = []
      allow(ActivityPub::DeliveryWorker).to receive(:push_bulk) do |inboxes, &block|
        jobs.concat(inboxes.map { |inbox| block.call(inbox) })
        Array.new(inboxes.size) { SecureRandom.hex(12) }
      end

      ActivityPub::DistributionWorker.new.perform(status.id)

      expect(jobs.map { |job| job[2] }).to eq [recipient.inbox_url]
      json = Oj.load(jobs.first[0])
      expect(json['type']).to eq 'Create'
      expect(json['expiry']).to eq expires_at.iso8601
      expect(json['object']).to start_with('bear:')
      expect(json.dig('signature', 'signatureValue')).to be_present
    end

    it 'still signs a limited Create without an expiry value' do
      payload = serialize_activity(status)
      expect(payload).not_to have_key('expiry')
      expect_signed(payload)
    end
  end

  it 'still signs a public Create with a nested Note and expiry' do
    status = Fabricate(:status, account: author, visibility: :public)
    StatusExpire.create!(status: status, expires_at: expires_at, action: :mark)

    payload = serialize_activity(status)
    expect(payload['type']).to eq 'Create'
    expect(payload['expiry']).to eq expires_at.iso8601
    expect(payload['object']['type']).to eq 'Note'
    expect(payload['object']['expiry']).to eq expires_at.iso8601
    expect_signed(payload)
  end
end
