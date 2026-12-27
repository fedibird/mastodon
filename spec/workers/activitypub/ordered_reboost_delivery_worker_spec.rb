# frozen_string_literal: true

require 'rails_helper'

RSpec.describe ActivityPub::OrderedReboostDeliveryWorker do
  let(:account) { Fabricate(:account) }
  let(:original) { Fabricate(:status, account: account) }
  let(:boost) { Fabricate(:status, account: account, reblog: original) }
  let(:operation) do
    ReboostOperation.create!(
      account: account,
      reblog_of_id: original.id,
      old_status_id: 1,
      new_status_id: boost.id,
      state: 'federating',
      reboost: true,
      undo_payload: '{"type":"Undo"}',
      undo_inboxes: ['https://remote.example/inbox']
    )
  end

  it 'stops on a permanent Undo rejection without retrying or announcing' do
    inbox = 'https://example.com/inbox'
    stub_request(:post, inbox).to_return(status: 410)
    allow(Reboost::Log).to receive(:emit)

    described_class.new.perform(operation.id, inbox)

    expect(a_request(:post, inbox)).to have_been_made.once
    expect(Reboost::Log).to have_received(:emit).with('undo_rejected', operation_id: operation.id)
  end

  it 'stops on a permanent Announce rejection after an accepted Undo' do
    inbox = 'https://example.com/inbox'
    stub_request(:post, inbox).to_return({ status: 202 }, { status: 410 })
    allow(Reboost::Log).to receive(:emit)

    described_class.new.perform(operation.id, inbox)

    expect(a_request(:post, inbox)).to have_been_made.twice
    expect(Reboost::Log).to have_received(:emit).with('announce_rejected', operation_id: operation.id)
    expect(Reboost::Log).not_to have_received(:emit).with('announce_after_undo', any_args)
  end

  it 'retries only the unfinished step and scopes Undo acceptance to one inbox' do
    inbox = 'https://example.com/inbox'
    requests = []
    other = 'https://example.com/other'
    stub_request(:post, other).to_return(status: 410)
    responses = [503, 202, 503]
    stub_request(:post, inbox).to_return do |request|
      requests << JSON.parse(request.body).fetch('type')
      { status: responses.shift || 202 }
    end

    2.times do
      expect { described_class.new.perform(operation.id, inbox) }.to raise_error(Mastodon::UnexpectedResponseError)
    end
    described_class.new.perform(operation.id, inbox)

    described_class.new.perform(operation.id, other)
    expect(a_request(:post, other).with(body: operation.undo_payload)).to have_been_made.once
    expect(requests).to eq %w(Undo Undo Announce Announce)
  end

  it 'attempts Undo before Announce on the same inbox' do
    order = []
    delivery = instance_double(ActivityPub::DeliveryWorker)
    allow(ActivityPub::DeliveryWorker).to receive(:new).and_return(delivery)
    allow(delivery).to receive(:perform_for_reboost) do |json, _account_id, inbox|
      order << [json.include?('Undo') ? :undo : :announce, inbox]
      :accepted
    end

    described_class.new.perform(operation.id, 'https://remote.example/inbox')

    expect(order.map(&:first)).to eq [:undo, :announce]
    expect(order.map(&:last).uniq).to eq ['https://remote.example/inbox']
  end

  it 'retries Undo before Announce on this inbox when the Undo delivery fails' do
    delivery = instance_double(ActivityPub::DeliveryWorker)
    allow(ActivityPub::DeliveryWorker).to receive(:new).and_return(delivery)
    calls = 0
    allow(delivery).to receive(:perform_for_reboost) do
      calls += 1
      raise Mastodon::UnexpectedResponseError if calls == 1
    end
    allow(ActivityPub::DeliveryWorker).to receive(:perform_async)

    expect { described_class.new.perform(operation.id, 'https://remote.example/inbox') }.to raise_error(Mastodon::UnexpectedResponseError)

    expect(ActivityPub::DeliveryWorker).not_to have_received(:perform_async)
    expect(calls).to eq 1
  end

  it 'retries the inbox when Announce delivery is suppressed' do
    delivery = instance_double(ActivityPub::DeliveryWorker)
    allow(ActivityPub::DeliveryWorker).to receive(:new).and_return(delivery)
    calls = 0
    allow(delivery).to receive(:perform_for_reboost) do
      calls += 1
      calls == 1 ? :accepted : :suppressed
    end

    expect { described_class.new.perform(operation.id, 'https://remote.example/inbox') }.to raise_error(described_class::AnnounceNotDelivered)

    expect(calls).to eq 2
  end

  it 'does not announce when Undo delivery is suppressed' do
    delivery = instance_double(ActivityPub::DeliveryWorker)
    allow(ActivityPub::DeliveryWorker).to receive(:new).and_return(delivery)
    allow(delivery).to receive(:perform_for_reboost).and_return(:suppressed)

    expect { described_class.new.perform(operation.id, 'https://remote.example/inbox') }.to raise_error(described_class::UndoNotDelivered)

    expect(delivery).to have_received(:perform_for_reboost).once
  end

  it 'does not announce after Undo when the replacement was removed' do
    boost.discard
    delivery = instance_double(ActivityPub::DeliveryWorker)
    allow(ActivityPub::DeliveryWorker).to receive(:new).and_return(delivery)
    allow(delivery).to receive(:perform_for_reboost).and_return(:accepted)

    described_class.new.perform(operation.id, 'https://remote.example/inbox')

    expect(delivery).to have_received(:perform_for_reboost).once.with('{"type":"Undo"}', account.id, 'https://remote.example/inbox')
  end

  it 'does not announce a cancelled replacement' do
    operation.update!(state: 'cancelled', error_code: 'unreblogged')
    delivery = instance_double(ActivityPub::DeliveryWorker)
    allow(ActivityPub::DeliveryWorker).to receive(:new).and_return(delivery)
    allow(delivery).to receive(:perform_for_reboost).and_return(:accepted)

    described_class.new.perform(operation.id, 'https://other.example/inbox')

    expect(delivery).to have_received(:perform_for_reboost).once.with('{"type":"Undo"}', account.id, 'https://other.example/inbox')
    expect(operation.reload.state).to eq 'cancelled'
  end

  it 'sends the saved Undo when the replacement wrapper is already gone' do
    operation.update!(new_status_id: nil)
    delivery = instance_double(ActivityPub::DeliveryWorker)
    allow(ActivityPub::DeliveryWorker).to receive(:new).and_return(delivery)
    allow(delivery).to receive(:perform_for_reboost).and_return(:accepted)

    described_class.new.perform(operation.id, 'https://remote.example/inbox')

    expect(delivery).to have_received(:perform_for_reboost).once.with('{"type":"Undo"}', account.id, 'https://remote.example/inbox')
  end
end
