# frozen_string_literal: true

require 'rails_helper'

RSpec.describe ActivityPub::Activity::Undo do
  let(:sender) { Fabricate(:account, domain: 'remote.test', uri: 'https://remote.test/users/a') }
  let(:original) { Fabricate(:status) }
  let(:uri) { 'https://remote.test/announces/one' }
  let(:target) { ActivityPub::TagManager.instance.uri_for(original) }

  def undo(object)
    described_class.new({ id: 'https://remote.test/undo/1', type: 'Undo', actor: sender.uri, object: object }.with_indifferent_access, sender).perform
  end

  it 'does not mistake an unknown reference tombstone for a known Announce' do
    undo(uri)
    follow = Fabricate(:follow, account: sender, target_account: original.account, uri: uri)
    undo(uri)
    expect(Follow.exists?(follow.id)).to be false
    expect(ReboostAnnounceState.superseded?(sender.id, uri)).to be true
  end

  it 'retries a legacy alias after an interrupted unknown-id Undo' do
    legacy = Fabricate(:status, account: sender, reblog: original, uri: 'https://remote.test/atom/one')
    ReboostAnnounceState.supersede!(sender.id, uri)
    undo(id: uri, type: 'Announce', object: target, atomUri: legacy.uri)
    expect(Status.exists?(legacy.id)).to be false
  end

  it 'rejects invalid targets without removing the wrapper and supports embedded ids' do
    wrapper = Fabricate(:status, account: sender, reblog: original, uri: uri)
    [true, 123, [], {}, { id: false }, nil, ''].each do |ref|
      undo(id: uri, type: 'Announce', object: ref)
      expect(Status.exists?(wrapper.id)).to be true
    end
    undo(id: uri, type: 'Announce', object: { id: target })
    expect(Status.exists?(wrapper.id)).to be false
  end

  it 'keeps live inboxes in order on both a redelivery and a worker retry' do
    one = Fabricate(:account)
    two = Fabricate(:account)
    stored = { 'delivered_to_account_ids' => [-1, two.id, one.id] }
    options = RemoteReboostHold.merge_delivery_options(stored, 'delivered_to_account_id' => two.id)
    expect(options['delivered_to_account_ids']).to eq [two.id, one.id]
    hold = RemoteReboostHold.new(delivery_options: stored, reblog_of: original)
    restored = Reboost::RemoteApplyWorker.new.send(:apply_options, hold)
    expect(restored).to include(delivered_to_account_ids: [two.id, one.id], delivered_to_account_id: two.id)
  end
end
