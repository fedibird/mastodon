# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Reboost::DeliveryResume do
  let(:account) { Fabricate(:account) }
  let(:original) { Fabricate(:status, account: account) }
  let(:boost) { Fabricate(:status, account: account, reblog: original) }
  let(:inbox) { 'https://example.net/inbox' }
  let(:operation) do
    ReboostOperation.create!(
      account: account, reblog_of_id: original.id, old_status_id: 1, new_status_id: boost.id,
      state: 'federating', removal_finished_at: Time.current, undo_inboxes: [inbox],
      undo_payload: '{"type":"Undo"}', local_enqueued_at: Time.current, notification_enqueued_at: Time.current
    )
  end

  it 'requeues a lost scheduled job once when the lease expires' do
    operation.update!(federation_enqueued_at: 6.minutes.ago)
    allow(Reboost::FederationWorker).to receive(:perform_in).and_return('jid')
    2.times { described_class.resume_outstanding! }
    expect(Reboost::FederationWorker).to have_received(:perform_in).with(10.seconds, operation.id).once
    expect(operation.reload.federation_enqueued_at).to be > 1.minute.ago
  end

  it 'leaves a nil jid unmarked and retries on the next pass' do
    allow(Reboost::FederationWorker).to receive(:perform_in).and_return(nil, 'jid')
    expect { described_class.enqueue_federation!(operation) }.to raise_error(described_class::EnqueueRejected)
    expect(operation.reload.federation_enqueued_at).to be_nil
    described_class.resume_outstanding!
    expect(operation.reload.federation_enqueued_at).to be_present
  end

  it 'does not complete an operation whose ordered inbox job was declined' do
    worker = Reboost::FederationWorker.new
    allow(worker).to receive(:announce_targets).and_return([inbox])
    allow(ActivityPub::OrderedReboostDeliveryWorker).to receive(:push_bulk).and_return([nil])
    expect { worker.perform(operation.id) }.to raise_error(described_class::EnqueueRejected)
    expect(operation.reload.state).to eq('federating')
  end

  it 'drops a standalone Undo after a replacement took over that exact activity' do
    worker = ActivityPub::DeliveryWorker.new
    expect(worker).not_to receive(:perform_request)
    options = { 'withdrawn_status_id' => operation.old_status_id, 'reblog_of_id' => original.id }
    expect(worker.perform(operation.undo_payload, account.id, inbox, options)).to be(false)
  end

  it 'drops an already queued Announce when its wrapper is discarded' do
    boost.discard!
    worker = ActivityPub::DeliveryWorker.new
    expect(worker).not_to receive(:perform_request)
    expect(worker.perform('{"type":"Announce"}', account.id, inbox, 'announce_status_id' => boost.id)).to be(false)
  end
end
