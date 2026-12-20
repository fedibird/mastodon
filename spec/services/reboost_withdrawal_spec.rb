# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Reboost::Withdrawal do
  let(:account) { Fabricate(:user, current_sign_in_at: Time.current).account }
  let(:original) { Fabricate(:status, account: account) }
  let(:wrapper) { ReblogService.new.call(account, original, visibility: 'public') }
  let(:inbox) { 'https://remote.example/users/reader/inbox' }

  before do
    allow(DistributionWorker).to receive(:perform_async).and_return('local')
    allow(LocalNotificationWorker).to receive(:perform_async).and_return('notification')
    allow(ActivityPub::DistributionWorker).to receive(:perform_async).and_return('announce')
    allow(RemovalWorker).to receive(:perform_async).and_return('remove')
    allow(Reboost::FederationWorker).to receive(:perform_async).and_return('undo')
    allow(Reboost::FederationWorker).to receive(:perform_in).and_return('ordered')
    wrapper
  end

  def withdraw
    described_class.new(account, original.id).call { |status| expect(status).to eq(wrapper) }
    ReboostOperation.find_by!(account: account, old_status_id: wrapper.id, state: 'withdrawing')
  end

  def finish(operation)
    RemovalWorker.new.perform(wrapper.id, 'withdrawal_id' => operation.id)
  end

  it 'checks authorization before cancelling or discarding' do
    pending = ReboostOperation.create!(account: account, reblog_of_id: original.id, state: 'pending')

    expect do
      described_class.new(account, original.id).call { raise Mastodon::NotPermittedError }
    end.to raise_error(Mastodon::NotPermittedError)

    expect(pending.reload.state).to eq('pending')
    expect(Status.exists?(wrapper.id)).to be(true)
    expect(RemovalWorker).not_to have_received(:perform_async)
  end

  it 'orders a normal boost after the exact Undo even after physical removal' do
    travel 301.seconds do
      allow(described_class).to receive(:undo_inboxes).with(wrapper).and_return([inbox])
      receipt = withdraw
      finish(receipt)
      expect(Status.unscoped.exists?(wrapper.id)).to be(false)
      replacement = ReblogService.new.call(account, original)
      operation = ReboostOperation.find_by!(new_status_id: replacement.id)
      expect(operation).to have_attributes(old_status_id: wrapper.id, undo_inboxes: [inbox], undo_payload: receipt.undo_payload, state: 'federating')
      expect(Reboost::FederationWorker).to have_received(:perform_in).with(10.seconds, operation.id)
      expect(ActivityPub::DistributionWorker).not_to have_received(:perform_async).with(replacement.id)

      worker = Reboost::FederationWorker.new
      allow(worker).to receive(:announce_targets).and_return([inbox])
      allow(ActivityPub::OrderedReboostDeliveryWorker).to receive(:push_bulk).and_return(['jid'])
      worker.perform(operation.id)
      expect(ActivityPub::OrderedReboostDeliveryWorker).to have_received(:push_bulk).with([inbox])
    end
  end

  it 'finishes the old removal before placing the next boost and ignores its late worker' do
    travel 301.seconds do
      receipt = withdraw
      replacement = ReblogService.new.call(account, original)
      expect(receipt.reload.removal_finished_at).to be_present
      expect(Status.unscoped.exists?(wrapper.id)).to be(false)
      finish(receipt)
      expect(original.reload.reblogs.pluck(:id)).to eq([replacement.id])
      expect(original.reblogs_count).to eq(1)
    end
  end

  it 'reduces the count on withdrawal of a reported wrapper without waiting for a new boost' do
    report = Fabricate(:report, account: account, target_account: account, status_ids: [wrapper.id])
    receipt = withdraw
    2.times { finish(receipt) }
    expect(original.reload.reblogs_count).to eq(0)
    expect(Status.unscoped.find(wrapper.id).deleted_at).to be_present
    expect(report.reload.status_ids).to include(wrapper.id)
    expect(ReboostCountRelease.exists?(status_id: wrapper.id)).to be(true)
  end

  it 'uses only personal inboxes for the limited Undo' do
    reader = Fabricate(:account, domain: 'remote.example', inbox_url: inbox, shared_inbox_url: 'https://remote.example/inbox')
    wrapper.update!(visibility: :limited)
    wrapper.capability_tokens.create!
    wrapper.mentions.create!(account: reader, silent: true)
    expect(withdraw.undo_inboxes).to eq([inbox])
  end

  it 'recovers a lost removal job with the saved wrapper id' do
    receipt = withdraw
    travel 301.seconds do
      2.times { Reboost::DeliveryResume.resume_outstanding! }
      expect(RemovalWorker).to have_received(:perform_async).with(wrapper.id, 'withdrawal_id' => receipt.id).twice
    end
  end
end
