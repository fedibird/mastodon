# frozen_string_literal: true

require 'rails_helper'
require 'tempfile'

RSpec.describe Mastodon::ReboostBridge do
  around do |example|
    Tempfile.create do |file|
      @state = file.path
      original = ENV['REBOOST_BRIDGE_STATE']
      begin
        ENV['REBOOST_BRIDGE_STATE'] = @state
        File.write(@state, "standby\n")
        example.run
      ensure
        ENV['REBOOST_BRIDGE_STATE'] = original
      end
    end
  end

  def guard(name, args = [1])
    described_class::Guard.new.call(name, { 'class' => name, 'args' => args }, 'default', nil) { :accepted }
  end

  it 'holds back all new classes and distinguishes the two removal payloads' do
    described_class::JOBS.each do |name|
      expect(name.constantize).to respond_to(:perform_async)
      expect { guard(name) }.to raise_error(RuntimeError, /standby/)
    end
    expect { guard('RemovalWorker', [1, { 'withdrawal_id' => 2 }]) }.to raise_error(RuntimeError, /standby/)
    expect(guard('RemovalWorker')).to eq(:accepted)
    expect(guard('RemovalWorker', [1, { 'original_removed' => true }])).to eq(:accepted)
    File.write(@state, "ready\n")
    described_class::JOBS.each { |name| expect(guard(name)).to eq(:accepted) }
    expect(guard('RemovalWorker', [1, { 'withdrawal_id' => 2 }])).to eq(:accepted)
  end

  it 'fails closed on malformed and missing state' do
    File.write(@state, 'other')
    expect { guard('Reboost::ResumeWorker') }.to raise_error(RuntimeError, /Invalid/)
    File.unlink(@state)
    expect { guard('Reboost::ResumeWorker') }.to raise_error(Errno::ENOENT)
  end

  it 'selects the same generation for both sides of the Announce lifecycle' do
    %w(Announce Undo).each do |type|
      expect(ActivityPub::Activity.factory({ 'type' => type }, nil).class.name).to eq("ActivityPub::Activity::Legacy#{type}")
    end
    File.write(@state, 'ready')
    %w(Announce Undo).each do |type|
      expect(ActivityPub::Activity.factory({ 'type' => type }, nil).class.name).to eq("ActivityPub::Activity::#{type}")
    end
  end

  it 'does not start new reboosts in either phase but keeps normal boosts available' do
    user = Fabricate(:user)
    original = Fabricate(:status, account: user.account)
    %w(standby ready).each do |phase|
      File.write(@state, phase)
      expect { ReblogService.new.call(user.account, original, reboost: true) }.to raise_error(Mastodon::ReboostDisabledError)
      expect(ReblogService.new.call(user.account, original)).to be_persisted
    end
    expect(user.account.statuses.where(reblog_of_id: original.id).count).to eq(1)
    expect(ReboostOperation.count).to eq(0)
  end

  it 'does not register the recovery timer before the consumer barrier' do
    template = ERB.new(Rails.root.join('config/sidekiq.yml').read)
    expect(template.result).not_to include('reboost_delivery_scheduler:')
    File.write(@state, 'ready')
    expect(template.result).to include('reboost_delivery_scheduler:')
  end
end
