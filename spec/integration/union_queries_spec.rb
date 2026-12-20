# frozen_string_literal: true

require 'rails_helper'

RSpec.describe PublishScope do
  let(:author) { Fabricate(:account) }
  let(:recipient) { Fabricate(:account) }
  let(:worker) { PublishEmojiReactionWorker.new }
  let(:sender) { Fabricate(:account) }
  let(:follower) { Fabricate(:account) }

  before do
    follower.follow!(author)
    recipient.follow!(author)
    Fabricate(:account).follow!(author, delivery: false)
    worker.instance_variable_set(:@account_id, sender.id)
  end

  def audience(visibility)
    status = Fabricate(:status, account: author, visibility: visibility)
    Fabricate(:mention, status: status, account: recipient)
    Fabricate(:mention, status: status, account: Fabricate(:account, domain: 'remote.example'))
    worker.instance_variable_set(:@status, status)
    worker.visibility_scope.pluck(:id)
  end

  it 'combines delivery followers, local mentions and sender for private posts' do
    expect(audience(:private)).to contain_exactly(sender.id, recipient.id, follower.id)
  end

  %i(limited direct).each do |visibility|
    it "does not include unmentioned followers for #{visibility} posts" do
      expect(audience(visibility)).to contain_exactly(sender.id, recipient.id)
    end
  end
end

RSpec.describe Account, '#conversation_statuses' do
  let(:author) { Fabricate(:account) }
  let(:recipient) { Fabricate(:account) }

  def mention(from, to, silent: false)
    status = Fabricate(:status, account: from)
    Fabricate(:mention, status: status, account: to, silent: silent)
    status
  end

  it 'keeps both directions in descending ID order and skips silent and unrelated mentions' do
    sent = mention(author, recipient)
    received = mention(recipient, author)
    mention(author, recipient, silent: true)
    mention(Fabricate(:account), author)

    expect(author.conversation_statuses(recipient).pluck(:id)).to eq([received.id, sent.id])
  end

  it 'preserves multiple matching rows but excludes blocked and suspended accounts' do
    sent = mention(author, recipient)
    Fabricate(:mention, status: sent, account: Fabricate(:account))
    blocked = Fabricate(:account)
    Fabricate(:block, account: author, target_account: blocked)
    mention(blocked, author)
    mention(Fabricate(:account, suspended: true), author)
    Fabricate(:account_domain_block, account: author, domain: 'hidden.example')
    mention(Fabricate(:account, domain: 'hidden.example'), author)

    expect(author.conversation_statuses(nil).pluck(:id)).to eq([sent.id, sent.id])
    expect(author.conversation_statuses(blocked)).to be_empty
  end
end

RSpec.describe ActivityPub::CustomEmojiDistributionWorker do
  let(:author) { Fabricate(:account) }
  let(:recipient) { Fabricate(:account) }

  it 'includes the remote follower and remote mention only once when they overlap' do
    worker = described_class.new
    status = Fabricate(:status, account: author, visibility: :private)
    sender = Fabricate(:account)
    follower = Fabricate(:account, domain: 'first.example')
    mentioned = Fabricate(:account, domain: 'second.example')
    both = Fabricate(:account, domain: 'both.example')
    follower.follow!(sender)
    both.follow!(sender)
    [both, mentioned, recipient].each { |account| Fabricate(:mention, status: status, account: account) }
    worker.instance_variable_set(:@status, status)
    worker.instance_variable_set(:@account, sender)

    expect(worker.send(:receivers).pluck(:id)).to contain_exactly(follower.id, mentioned.id, both.id)
  end
end

RSpec.describe BatchedRemoveStatusService do
  let(:author) { Fabricate(:account) }
  let(:status) { Fabricate(:status, account: author) }
  let(:owner) { Fabricate(:user).account }
  let(:manager) { FeedManager.instance }

  it 'unpushes once per active home feed across follows and subscriptions' do
    follower = Fabricate(:user).account
    follower.follow!(author)
    subscriber = Fabricate(:user).account
    owner.follow!(author)
    [owner, subscriber].each { |account| Fabricate(:account_subscribe, account: account, target_account: author) }
    Fabricate(:user, current_sign_in_at: nil).account.follow!(author)
    allow(manager).to receive(:unpush_from_home)

    described_class.new.send(:unpush_from_home_timelines, author, [status])

    expect(manager).to have_received(:unpush_from_home).with(owner, status).once
    expect(manager).to have_received(:unpush_from_home).with(subscriber, status).once
    expect(manager).to have_received(:unpush_from_home).with(follower, status).once
    expect(manager).to have_received(:unpush_from_home).exactly(3).times
  end

  it 'unpushes once per list across membership and subscriptions' do
    owner.follow!(author)
    member_only = Fabricate(:list, account: owner)
    subscription_only = Fabricate(:list, account: owner)
    both = Fabricate(:list, account: owner)
    [member_only, both].each { |list| Fabricate(:list_account, account: author, list: list) }
    [subscription_only, both].each { |list| Fabricate(:account_subscribe, account: owner, target_account: author, list: list) }
    allow(manager).to receive(:unpush_from_list)

    described_class.new.send(:unpush_from_list_timelines, author, [status])

    [member_only, subscription_only, both].each { |list| expect(manager).to have_received(:unpush_from_list).with(list, status).once }
    expect(manager).to have_received(:unpush_from_list).exactly(3).times
  end
end

RSpec.describe FeedManager, '#merge_into_home' do
  let(:author) { Fabricate(:account) }
  let(:recipient) { Fabricate(:account) }

  it 'keeps public media only and excludes boosts of deleted or expired originals' do
    viewer = Fabricate(:user, current_sign_in_at: Time.current).account
    viewer.follow!(author)
    manager = described_class.instance
    allow(manager).to receive(:add_to_feed)

    %i(deleted_at expired_at).each do |field|
      source = Fabricate(:status, account: recipient)
      Fabricate(:media_attachment, account: recipient, status: source)
      Fabricate(:status, account: author, reblog: source)
      source.update_column(field, Time.current)
    end
    hidden = Fabricate(:status, account: author, visibility: :unlisted)
    Fabricate(:media_attachment, account: author, status: hidden)
    visible = Fabricate(:status, account: author, visibility: :public)
    Fabricate(:media_attachment, account: author, status: visible)
    Fabricate(:status, account: author, reblog: Fabricate(:status, account: recipient))

    manager.merge_into_home(author, viewer, media_only: true, show_reblogs: true, public_only: true)

    expect(manager).to have_received(:add_to_feed).with(:home, viewer.id, visible, anything).once
    expect(manager).to have_received(:add_to_feed).once
  end

  it 'adds only original media posts and boosts of media posts, once each' do
    viewer = Fabricate(:user).account
    viewer.follow!(author)
    original = Fabricate(:status, account: author)
    2.times { Fabricate(:media_attachment, account: author, status: original) }
    source = Fabricate(:status, account: recipient)
    Fabricate(:media_attachment, account: recipient, status: source)
    boost = Fabricate(:status, account: author, reblog: source)
    Fabricate(:status, account: author)
    manager = described_class.instance
    allow(manager).to receive(:add_to_feed)

    manager.merge_into_home(author, viewer, media_only: true, show_reblogs: true)

    expect(manager).to have_received(:add_to_feed).with(:home, viewer.id, original, anything).once
    expect(manager).to have_received(:add_to_feed).with(:home, viewer.id, boost, anything).once
    expect(manager).to have_received(:add_to_feed).twice
  end
end

RSpec.describe ActivityPub::FetchOutboxService do
  it 'omits an existing Create and retains new Creates and unboosted Announce targets' do
    remote = Fabricate(:account, domain: 'remote.example')
    known = Fabricate(:status, account: remote)
    target = Fabricate(:status, account: Fabricate(:account, domain: 'other.example'))
    created = { 'type' => 'Create', 'object' => { 'id' => 'https://remote.example/new' } }
    announce = { 'type' => 'Announce', 'object' => target.uri }
    items = [{ 'type' => 'Create', 'object' => known.uri }, created, announce]
    service = described_class.new
    service.instance_variable_set(:@account, remote)
    service.instance_variable_set(:@options, { limit: 2 })

    result, = service.send(:collection_items, { 'type' => 'OrderedCollectionPage', 'orderedItems' => items })

    expect(result).to eq([created, announce])
  end
end
