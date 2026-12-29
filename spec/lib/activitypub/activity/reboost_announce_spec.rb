# frozen_string_literal: true

require 'rails_helper'

RSpec.describe ActivityPub::Activity::Announce do
  let(:sender) { Fabricate(:account, followers_url: 'http://example.com/followers', uri: 'https://example.com/actor', domain: 'example.com') }
  let(:status) { Fabricate(:status) }
  let(:object_uri) { ActivityPub::TagManager.instance.uri_for(status) }

  before do
    Fabricate(:account).follow!(sender)
  end

  def announce(id, published)
    described_class.new(announce_json(id, published), sender).perform
  end

  def announce_json(id, published)
    {
      id: id,
      type: 'Announce',
      actor: sender.uri,
      published: published,
      object: object_uri,
      to: sender.followers_url,
    }.with_indifferent_access
  end

  it 'does not replay a hold consumed while waiting for the pair lock' do
    Fabricate(:user, account: status.account)
    json = announce_json('https://example.com/announce/cached', Time.current.iso8601)
    wrapper = described_class.new(json, sender, delivery: true).perform
    notices = Notification.where(account: status.account, activity: wrapper, type: :reblog)
    expect(notices.count).to eq 1

    hold = RemoteReboostHold.create!(account: sender, reblog_of: status, activity_uri: json[:id],
                                     payload: json, available_at: Time.current, published_at: Time.current,
                                     delivery_options: { 'delivery' => true })
    worker = Reboost::RemoteApplyWorker.new
    allow(worker).to receive(:with_redis_lock).and_wrap_original do |method, key, &block|
      # Model another connection committing DELETE after preview, without
      # invalidating this worker's query cache or leaving the test transaction.
      RemoteReboostHold.connection.raw_connection.exec_params('DELETE FROM remote_reboost_holds WHERE id = $1', [hold.id])
      method.call(key, &block)
    end

    allow(described_class).to receive(:new).and_call_original
    RemoteReboostHold.cache { worker.perform(hold.id) }
    expect(notices.reload.size).to eq 1
    expect(described_class).not_to have_received(:new)
  end

  it 'reuses the author notification if delivery failed before notified_at was recorded' do
    Fabricate(:user, account: status.account)
    json = announce_json('https://example.com/announce/recovery', Time.current.iso8601)
    attempt = described_class.new(json, sender, delivery: true)
    allow(attempt).to receive(:notify_about_mentions).and_raise(Redis::BaseConnectionError)
    expect { attempt.perform }.to raise_error(Redis::BaseConnectionError)

    wrapper = sender.statuses.find_by!(reblog_of_id: status.id)
    notices = Notification.where(account: status.account, activity: wrapper, type: :reblog)
    original = notices.sole.id
    hold = RemoteReboostHold.find_by!(activity_uri: json[:id])
    expect(hold.delivery_options['notified_at']).to be_nil
    Reboost::RemoteApplyWorker.new.perform(hold.id)
    expect(notices.reload.pluck(:id)).to eq [original]
    expect(RemoteReboostHold.exists?(hold.id)).to be false
  end

  it 'keeps one boost and ignores a redelivery of the same Announce id' do
    first = announce('https://example.com/announce/a', 10.minutes.ago.iso8601)
    created = first.created_at

    again = announce('https://example.com/announce/a', 1.minute.ago.iso8601)

    expect(again.id).to eq first.id
    expect(again.reload.created_at).to eq created
    expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
  end

  it 'replaces the boost when a newer Announce id arrives after the cooldown' do
    first = announce('https://example.com/announce/a', 10.minutes.ago.iso8601)

    travel 301.seconds do
      second = announce('https://example.com/announce/b', Time.current.iso8601)

      expect(second.id).not_to eq first.id
      expect(second.uri).to eq 'https://example.com/announce/b'
      expect(Status.find_by(id: first.id)).to be_nil
      expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
      expect(status.reload.reblogs_count).to eq 1
    end
  end

  it 'holds a newer id during the cooldown and applies it later' do
    announce('https://example.com/announce/a', 1.minute.ago.iso8601)
    announce('https://example.com/announce/b', Time.current.iso8601)

    expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/a'
    hold = RemoteReboostHold.find_by(account: sender, reblog_of: status)
    expect(hold.activity_uri).to eq 'https://example.com/announce/b'

    announce('https://example.com/announce/a', 1.minute.ago.iso8601)
    expect(hold.reload.activity_uri).to eq 'https://example.com/announce/b'

    travel 301.seconds do
      Reboost::RemoteApplyWorker.new.perform(hold.id)
      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/b'
      expect(RemoteReboostHold.find_by(id: hold.id)).to be_nil
    end
  end

  # A real Misskey server was not used. An Announce with the same timestamp,
  # or with published omitted, stays superseded here and is not measured remotely.
  it 'keeps the current boost when another id has the same or a missing published time' do
    published = 10.minutes.ago.iso8601
    first = announce('https://example.com/announce/a', published)

    travel 301.seconds do
      announce('https://example.com/announce/b', published)
      described_class.new({
        id: 'https://example.com/announce/c',
        type: 'Announce',
        actor: sender.uri,
        object: object_uri,
        to: sender.followers_url,
      }.with_indifferent_access, sender).perform

      expect(sender.statuses.find_by(reblog_of_id: status.id).id).to eq first.id
      expect(ReboostAnnounceState.superseded?(sender.id, 'https://example.com/announce/b')).to be true
      expect(ReboostAnnounceState.superseded?(sender.id, 'https://example.com/announce/c')).to be true
    end
  end

  it 'does not let a delayed older Announce roll back a newer one' do
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)
    travel 301.seconds do
      newer = announce('https://example.com/announce/b', Time.current.iso8601)
      announce('https://example.com/announce/a', 20.minutes.ago.iso8601)

      expect(sender.statuses.find_by(reblog_of_id: status.id).id).to eq newer.id
      expect(ReboostAnnounceState.superseded?(sender.id, 'https://example.com/announce/a')).to be true
    end
  end

  it 'removes only the Announce id named by Undo' do
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)
    travel 301.seconds do
      newer = announce('https://example.com/announce/b', Time.current.iso8601)
      ActivityPub::Activity::Undo.new({
        id: 'https://example.com/undo/a',
        type: 'Undo',
        actor: sender.uri,
        object: { id: 'https://example.com/announce/a', type: 'Announce', object: object_uri },
      }.with_indifferent_access, sender).perform

      expect(sender.statuses.find_by(reblog_of_id: status.id).id).to eq newer.id

      ActivityPub::Activity::Undo.new({
        id: 'https://example.com/undo/b',
        type: 'Undo',
        actor: sender.uri,
        object: { id: 'https://example.com/announce/b', type: 'Announce', object: object_uri },
      }.with_indifferent_access, sender).perform

      expect(sender.statuses.where(reblog_of_id: status.id)).to be_empty
      expect(announce('https://example.com/announce/b', Time.current.iso8601)).to be_nil
    end
  end

  it 'locks Announce and an id-reference Undo on the original status' do
    keys = []
    allow(RedisLock).to receive(:acquire).and_wrap_original do |method, **kwargs, &block|
      keys << kwargs[:key]
      method.call(**kwargs, &block)
    end

    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)
    ActivityPub::Activity::Undo.new({
      id: 'https://example.com/undo/a',
      type: 'Undo',
      actor: sender.uri,
      object: 'https://example.com/announce/a',
    }.with_indifferent_access, sender).perform

    key = "lock:#{Reboost::AnnounceLock.key(sender.id, status.id)}"
    expect(keys.count(key)).to be >= 2
    uri_key = Reboost::AnnounceLock.activity_key(sender.id, 'https://example.com/announce/a')
    expect(keys.count("lock:#{uri_key}")).to be >= 2
    expect(sender.statuses.where(reblog_of_id: status.id)).to be_empty
  end

  it 'cancels a held Announce when Undo names only its id' do
    announce('https://example.com/announce/a', 1.minute.ago.iso8601)
    announce('https://example.com/announce/b', Time.current.iso8601)
    ActivityPub::Activity::Undo.new({
      id: 'https://example.com/undo/b',
      type: 'Undo',
      actor: sender.uri,
      object: 'https://example.com/announce/b',
    }.with_indifferent_access, sender).perform

    expect(RemoteReboostHold.where(account: sender, reblog_of: status)).to be_empty
    expect(ReboostAnnounceState.superseded?(sender.id, 'https://example.com/announce/b')).to be true

    travel 301.seconds do
      expect(announce('https://example.com/announce/b', Time.current.iso8601)).to be_nil
      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/a'
    end
  end

  it 'finishes a discarded boost before accepting a newer Announce' do
    first = announce('https://example.com/announce/a', 10.minutes.ago.iso8601)
    first.discard

    travel 301.seconds do
      second = announce('https://example.com/announce/b', Time.current.iso8601)

      expect(second.uri).to eq 'https://example.com/announce/b'
      expect(Status.unscoped.find_by(id: first.id)).to be_nil
      expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
      expect(status.reload.reblogs_count).to eq 1
    end
  end

  it 'holds the newer Announce while removal of the discarded boost is locked' do
    first = announce('https://example.com/announce/a', 10.minutes.ago.iso8601)
    first.discard
    blocked = true
    allow(Reboost::RemoteApplyWorker).to receive(:perform_at).and_return('job-id')
    allow_any_instance_of(RemoveStatusService).to receive(:call).and_wrap_original do |method, *args, **kwargs|
      raise Mastodon::RaceConditionError if blocked

      method.call(*args, **kwargs)
    end

    travel 301.seconds do
      expect(announce('https://example.com/announce/b', Time.current.iso8601)).to be_nil
      hold = RemoteReboostHold.find_by(account: sender, reblog_of: status)
      expect(hold.activity_uri).to eq 'https://example.com/announce/b'
      expect(sender.statuses.where(reblog_of_id: status.id)).to be_empty

      blocked = false
      Reboost::RemoteApplyWorker.new.perform(hold.id)

      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/b'
      expect(Status.unscoped.find_by(id: first.id)).to be_nil
      expect(status.reload.reblogs_count).to eq 1
    end
  end

  it 'keeps the held Announce when an older unseen id arrives after the cooldown' do
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)

    hold = nil
    travel 60.seconds do
      announce('https://example.com/announce/c', Time.current.iso8601)
      hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
      expect(hold.activity_uri).to eq 'https://example.com/announce/c'
    end

    travel 301.seconds do
      announce('https://example.com/announce/d', 271.seconds.ago.iso8601)
      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/a'
      expect(hold.reload.activity_uri).to eq 'https://example.com/announce/c'
      expect(ReboostAnnounceState.superseded?(sender.id, 'https://example.com/announce/d')).to be true

      Reboost::RemoteApplyWorker.new.perform(hold.id)
      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/c'
      expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
    end
  end

  it 'applies the held Announce once when the same id is fetched after the cooldown' do
    Fabricate(:user, account: status.account)
    inbox_x = Fabricate(:account)
    inbox_y = Fabricate(:account)
    allow(DistributionWorker).to receive(:perform_async).and_return('job-id')
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)

    published = nil
    travel 60.seconds do
      published = Time.current.iso8601
      described_class.new(announce_json('https://example.com/announce/c', published), sender, delivery: true, override_timestamps: true, delivered_to_account_id: inbox_x.id).perform
      described_class.new(announce_json('https://example.com/announce/c', published), sender, delivery: true, override_timestamps: true, delivered_to_account_id: inbox_y.id).perform
    end

    hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
    expect(hold.activity_uri).to eq 'https://example.com/announce/c'

    travel 301.seconds do
      described_class.new(announce_json('https://example.com/announce/c', published), sender, delivery: false).perform
      boost = sender.statuses.find_by!(reblog_of_id: status.id)
      expect(boost.uri).to eq 'https://example.com/announce/c'
      expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
      expect(boost.mentions.where(account_id: [inbox_x.id, inbox_y.id]).pluck(:account_id)).to contain_exactly(inbox_x.id, inbox_y.id)
      expect(Notification.where(account: status.account, from_account: sender, activity: boost, type: :reblog).count).to eq 1
      expect(DistributionWorker).to have_received(:perform_async).with(boost.id).once
      expect(RemoteReboostHold.find_by(id: hold.id)).to be_nil

      Reboost::RemoteApplyWorker.new.perform(hold.id)
      expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
      expect(Notification.where(account: status.account, from_account: sender, type: :reblog).count).to eq 1
    end
  end

  it 'keeps a held Announce when the same id arrives without published' do
    Fabricate(:user, account: status.account)
    inbox = Fabricate(:account)
    allow(DistributionWorker).to receive(:perform_async).and_return('job-id')
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)

    published = nil
    travel 60.seconds do
      published = Time.current.iso8601
      described_class.new(announce_json('https://example.com/announce/c', published), sender, delivery: true, override_timestamps: true, delivered_to_account_id: inbox.id).perform
      undated = announce_json('https://example.com/announce/c', nil)
      undated.delete('published')
      described_class.new(undated, sender, delivery: false).perform

      hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
      expect(hold.activity_uri).to eq 'https://example.com/announce/c'
      expect(hold.payload['published']).to eq published
      expect(hold.delivery_options['delivered_to_account_ids']).to contain_exactly(inbox.id)
      expect(ReboostAnnounceState.superseded?(sender.id, 'https://example.com/announce/c')).to be false
      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/a'
    end

    travel 301.seconds do
      undated = announce_json('https://example.com/announce/c', nil)
      undated.delete('published')
      described_class.new(undated, sender, delivery: false).perform
      boost = sender.statuses.find_by!(reblog_of_id: status.id)
      expect(boost.uri).to eq 'https://example.com/announce/c'
      expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
      expect(boost.mentions.where(account_id: inbox.id)).to exist
      expect(Notification.where(account: status.account, from_account: sender, activity: boost, type: :reblog).count).to eq 1
      expect(DistributionWorker).to have_received(:perform_async).with(boost.id).once
      expect(RemoteReboostHold.find_by(account: sender, reblog_of: status)).to be_nil
      expect(ReboostAnnounceState.superseded?(sender.id, 'https://example.com/announce/c')).to be false
    end
  end

  it 'applies the stored payload when the same held id arrives after Undo' do
    Fabricate(:user, account: status.account)
    inbox = Fabricate(:account)
    allow(DistributionWorker).to receive(:perform_async).and_return('job-id')
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)
    ActivityPub::Activity::Undo.new({
      id: 'https://example.com/undo/a',
      type: 'Undo',
      actor: sender.uri,
      object: { id: 'https://example.com/announce/a', type: 'Announce', object: object_uri },
    }.with_indifferent_access, sender).perform
    expect(sender.statuses.where(reblog_of_id: status.id)).to be_empty

    published = nil
    hold_id = nil
    travel 60.seconds do
      published = Time.current.iso8601
      described_class.new(announce_json('https://example.com/announce/c', published), sender, delivery: true, override_timestamps: true, delivered_to_account_id: inbox.id).perform
      hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
      hold_id = hold.id
      expect(hold.activity_uri).to eq 'https://example.com/announce/c'
      expect(hold.payload['published']).to eq published
      expect(sender.statuses.where(reblog_of_id: status.id)).to be_empty
    end

    travel 301.seconds do
      fetched = announce_json('https://example.com/announce/c', nil)
      fetched.delete('published')
      fetched['to'] = ActivityPub::TagManager::COLLECTIONS[:public]
      described_class.new(fetched, sender, delivery: false).perform
      boost = sender.statuses.find_by!(reblog_of_id: status.id)
      expect(boost.uri).to eq 'https://example.com/announce/c'
      expect(boost.created_at).to be_within(1.second).of(Time.zone.parse(published))
      expect(boost.visibility).to eq 'private'
      expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
      expect(boost.mentions.where(account_id: inbox.id)).to exist
      expect(Notification.where(account: status.account, from_account: sender, activity: boost, type: :reblog).count).to eq 1
      expect(DistributionWorker).to have_received(:perform_async).with(boost.id).once
      expect(RemoteReboostHold.find_by(id: hold_id)).to be_nil

      Reboost::RemoteApplyWorker.new.perform(hold_id)
      expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
      expect(Notification.where(account: status.account, from_account: sender, type: :reblog).count).to eq 1
    end
  end

  it 'resumes follower delivery when it fails after the held status is saved' do
    Fabricate(:user, account: status.account)
    allow(DistributionWorker).to receive(:perform_async).and_return('job-id')
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)

    hold = nil
    travel 60.seconds do
      described_class.new(announce_json('https://example.com/announce/c', Time.current.iso8601), sender, delivery: true, override_timestamps: true).perform
      hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/a'
    end

    calls = 0
    allow(DistributionWorker).to receive(:perform_async) do |status_id|
      calls += 1
      raise Redis::BaseConnectionError if calls == 1

      status_id
    end

    travel 301.seconds do
      expect { Reboost::RemoteApplyWorker.new.perform(hold.id) }.to raise_error(Redis::BaseConnectionError)
      boost = sender.statuses.find_by!(reblog_of_id: status.id)
      expect(boost.uri).to eq 'https://example.com/announce/c'
      expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
      expect(RemoteReboostHold.find_by(id: hold.id)).to be_present
      expect(Notification.where(account: status.account, from_account: sender, activity: boost, type: :reblog).count).to eq 1

      Reboost::RemoteApplyWorker.new.perform(hold.id)

      expect(sender.statuses.where(reblog_of_id: status.id).pluck(:id)).to eq [boost.id]
      expect(Notification.where(account: status.account, from_account: sender, activity: boost, type: :reblog).count).to eq 1
      expect(calls).to eq 2
      expect(RemoteReboostHold.find_by(id: hold.id)).to be_nil
      expect(ReboostAnnounceState.current_for(sender.id, status.id)&.uri).to eq 'https://example.com/announce/c'
      expect(ReboostCooldown.remaining_seconds(sender.id, status.id)).to be_positive
    end
  end

  it 'resumes follower delivery when a direct replacement fails after the status is saved' do
    Fabricate(:user, account: status.account)
    allow(DistributionWorker).to receive(:perform_async).and_return('job-id')
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)

    published = nil
    calls = 0
    allow(DistributionWorker).to receive(:perform_async) do |status_id|
      calls += 1
      raise Redis::BaseConnectionError if calls == 1

      status_id
    end

    travel 301.seconds do
      published = Time.current.iso8601
      json = announce_json('https://example.com/announce/c', published)
      expect { described_class.new(json, sender, delivery: true, override_timestamps: true).perform }.to raise_error(Redis::BaseConnectionError)

      boost = sender.statuses.find_by!(reblog_of_id: status.id)
      expect(boost.uri).to eq 'https://example.com/announce/c'
      expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
      hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
      expect(hold.activity_uri).to eq 'https://example.com/announce/c'
      expect(hold.apply_enqueued_at).to be_nil
      expect(Notification.where(account: status.account, from_account: sender, activity: boost, type: :reblog).count).to eq 1

      described_class.new(json, sender, delivery: true, override_timestamps: true).perform

      expect(sender.statuses.where(reblog_of_id: status.id).pluck(:id)).to eq [boost.id]
      expect(Notification.where(account: status.account, from_account: sender, activity: boost, type: :reblog).count).to eq 1
      expect(calls).to eq 2
      expect(RemoteReboostHold.find_by(account: sender, reblog_of: status)).to be_nil
      expect(ReboostAnnounceState.current_for(sender.id, status.id)&.uri).to eq 'https://example.com/announce/c'
      expect(ReboostCooldown.remaining_seconds(sender.id, status.id)).to be_positive
    end
  end

  it 'recovers a direct replacement from the scheduler when the process stops after the hold is saved' do
    Fabricate(:user, account: status.account)
    allow(DistributionWorker).to receive(:perform_async).and_return('job-id')
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)
    crash = Class.new(Exception)
    stop = true
    allow(ReboostAnnounceState).to receive(:supersede!).and_wrap_original do |method, *args, **kwargs|
      raise crash if stop && args[1] == 'https://example.com/announce/a'

      method.call(*args, **kwargs)
    end

    travel 301.seconds do
      json = announce_json('https://example.com/announce/c', Time.current.iso8601)
      expect { described_class.new(json, sender, delivery: true, override_timestamps: true).perform }.to raise_error(crash)

      hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
      expect(hold.activity_uri).to eq 'https://example.com/announce/c'
      expect(hold.apply_enqueued_at).to be_nil
      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/a'

      stop = false
      Scheduler::ReboostDeliveryScheduler.new.perform

      boost = sender.statuses.find_by!(reblog_of_id: status.id)
      expect(boost.uri).to eq 'https://example.com/announce/c'
      expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
      expect(Status.find_by(uri: 'https://example.com/announce/a')).to be_nil
      expect(Notification.where(account: status.account, from_account: sender, activity: boost, type: :reblog).count).to eq 1
      expect(DistributionWorker).to have_received(:perform_async).with(boost.id)
      expect(RemoteReboostHold.find_by(account: sender, reblog_of: status)).to be_nil
      expect(ReboostAnnounceState.current_for(sender.id, status.id)&.uri).to eq 'https://example.com/announce/c'
      expect(ReboostCooldown.remaining_seconds(sender.id, status.id)).to be_positive
    end
  end

  it 'recovers an Announce after Undo from the scheduler when the process stops after the hold is saved' do
    Fabricate(:user, account: status.account)
    allow(DistributionWorker).to receive(:perform_async).and_return('job-id')
    announce('https://example.com/announce/a', Time.current.iso8601)
    ActivityPub::Activity::Undo.new({
      id: 'https://example.com/undo/a',
      type: 'Undo',
      actor: sender.uri,
      object: { id: 'https://example.com/announce/a', type: 'Announce', object: object_uri },
    }.with_indifferent_access, sender).perform
    expect(sender.statuses.where(reblog_of_id: status.id)).to be_empty

    crash = Class.new(Exception)
    stop = true
    allow_any_instance_of(described_class).to receive(:process_status).and_wrap_original do |method, *args|
      raise crash if stop

      method.call(*args)
    end

    travel 301.seconds do
      json = announce_json('https://example.com/announce/b', Time.current.iso8601)
      expect { described_class.new(json, sender, delivery: true, override_timestamps: true).perform }.to raise_error(crash)

      hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
      expect(hold.activity_uri).to eq 'https://example.com/announce/b'
      expect(hold.apply_enqueued_at).to be_nil
      expect(sender.statuses.where(reblog_of_id: status.id)).to be_empty

      stop = false
      Scheduler::ReboostDeliveryScheduler.new.perform

      boost = sender.statuses.find_by!(reblog_of_id: status.id)
      expect(boost.uri).to eq 'https://example.com/announce/b'
      expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
      expect(Notification.where(account: status.account, from_account: sender, activity: boost, type: :reblog).count).to eq 1
      expect(DistributionWorker).to have_received(:perform_async).with(boost.id)
      expect(RemoteReboostHold.find_by(account: sender, reblog_of: status)).to be_nil
      expect(ReboostAnnounceState.current_for(sender.id, status.id)&.uri).to eq 'https://example.com/announce/b'
      expect(ReboostCooldown.remaining_seconds(sender.id, status.id)).to be_positive
    end
  end

  it 'ends the held Announce when a newer id arrives after the cooldown' do
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)

    travel 60.seconds do
      announce('https://example.com/announce/c', Time.current.iso8601)
      expect(RemoteReboostHold.find_by!(account: sender, reblog_of: status).activity_uri).to eq 'https://example.com/announce/c'
    end

    travel 301.seconds do
      replacement = announce('https://example.com/announce/e', Time.current.iso8601)
      expect(replacement.uri).to eq 'https://example.com/announce/e'
      expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
      expect(RemoteReboostHold.find_by(account: sender, reblog_of: status)).to be_nil
      expect(ReboostAnnounceState.superseded?(sender.id, 'https://example.com/announce/c')).to be true
    end
  end

  it 'does not revive an Announce that a newer hold already replaced' do
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)

    hold = nil
    travel 60.seconds do
      announce('https://example.com/announce/b', 30.seconds.ago.iso8601)
      announce('https://example.com/announce/c', Time.current.iso8601)
      hold = RemoteReboostHold.find_by(account: sender, reblog_of: status)
      expect(hold.activity_uri).to eq 'https://example.com/announce/c'
      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/a'
      expect(ReboostAnnounceState.superseded?(sender.id, 'https://example.com/announce/b')).to be true

      announce('https://example.com/announce/b', 30.seconds.ago.iso8601)
      undated = announce_json('https://example.com/announce/b-undated', nil)
      undated.delete('published')
      described_class.new(undated, sender).perform
      expect(hold.reload.activity_uri).to eq 'https://example.com/announce/c'
      expect(ReboostAnnounceState.superseded?(sender.id, 'https://example.com/announce/b-undated')).to be true
    end

    travel 301.seconds do
      Reboost::RemoteApplyWorker.new.perform(hold.id)
      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/c'
    end

    ActivityPub::Activity::Undo.new({
      id: 'https://example.com/undo/c',
      type: 'Undo',
      actor: sender.uri,
      object: { id: 'https://example.com/announce/c', type: 'Announce', object: object_uri },
    }.with_indifferent_access, sender).perform
    expect(sender.statuses.where(reblog_of_id: status.id)).to be_empty

    travel 700.seconds do
      announce('https://example.com/announce/b', 30.seconds.ago.iso8601)
      expect(sender.statuses.where(reblog_of_id: status.id)).to be_empty
      expect(ReboostAnnounceState.superseded?(sender.id, 'https://example.com/announce/b')).to be true
    end
  end

  it 'holds a new Announce id after Undo until the cooldown from the removed boost ends' do
    announce('https://example.com/announce/a', Time.current.iso8601)
    ActivityPub::Activity::Undo.new({
      id: 'https://example.com/undo/a',
      type: 'Undo',
      actor: sender.uri,
      object: { id: 'https://example.com/announce/a', type: 'Announce', object: object_uri },
    }.with_indifferent_access, sender).perform

    expect(sender.statuses.where(reblog_of_id: status.id)).to be_empty

    hold = nil
    travel 60.seconds do
      expect(announce('https://example.com/announce/b', Time.current.iso8601)).to be_nil
      hold = RemoteReboostHold.find_by(account: sender, reblog_of: status)
      expect(hold.activity_uri).to eq 'https://example.com/announce/b'
      expect(hold.available_at).to be_within(5.seconds).of(240.seconds.from_now)
      expect(sender.statuses.where(reblog_of_id: status.id)).to be_empty
    end

    travel 301.seconds do
      Reboost::RemoteApplyWorker.new.perform(hold.id)
      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/b'
    end
  end

  it 'does not apply a held Announce after Undo removes that id' do
    announce('https://example.com/announce/a', Time.current.iso8601)
    ActivityPub::Activity::Undo.new({
      id: 'https://example.com/undo/a',
      type: 'Undo',
      actor: sender.uri,
      object: { id: 'https://example.com/announce/a', type: 'Announce', object: object_uri },
    }.with_indifferent_access, sender).perform

    hold_id = nil
    travel 60.seconds do
      announce('https://example.com/announce/b', Time.current.iso8601)
      hold = RemoteReboostHold.find_by(account: sender, reblog_of: status)
      hold_id = hold.id
      ActivityPub::Activity::Undo.new({
        id: 'https://example.com/undo/b',
        type: 'Undo',
        actor: sender.uri,
        object: 'https://example.com/announce/b',
      }.with_indifferent_access, sender).perform

      expect(RemoteReboostHold.find_by(id: hold_id)).to be_nil
    end

    travel 361.seconds do
      Reboost::RemoteApplyWorker.new.perform(hold_id)
      expect(sender.statuses.where(reblog_of_id: status.id)).to be_empty
    end
  end

  it 'applies the hold payload that is current inside the lock' do
    announce('https://example.com/announce/a', 1.minute.ago.iso8601)
    announce('https://example.com/announce/b', Time.current.iso8601)
    hold = RemoteReboostHold.find_by(account: sender, reblog_of: status)
    published = Time.current
    hold.update!(
      activity_uri: 'https://example.com/announce/c',
      published_at: published,
      payload: {
        id: 'https://example.com/announce/c',
        type: 'Announce',
        actor: sender.uri,
        published: published.iso8601,
        object: object_uri,
        to: sender.followers_url,
      }
    )

    travel 301.seconds do
      Reboost::RemoteApplyWorker.new.perform(hold.id)
      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/c'
      expect(RemoteReboostHold.find_by(id: hold.id)).to be_nil
    end
  end

  it 'reapplies a held Announce with the delivery context and a new snowflake id' do
    older = 10.minutes.ago
    newer = 5.minutes.ago
    Fabricate(:user, account: status.account)
    described_class.new(announce_json('https://example.com/announce/a', older.iso8601), sender, delivery: true, override_timestamps: true).perform
    ActivityPub::Activity::Undo.new({
      id: 'https://example.com/undo/a',
      type: 'Undo',
      actor: sender.uri,
      object: { id: 'https://example.com/announce/a', type: 'Announce', object: object_uri },
    }.with_indifferent_access, sender).perform

    described_class.new(announce_json('https://example.com/announce/b', newer.iso8601), sender, delivery: true, override_timestamps: true).perform
    hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
    expect(hold.delivery_options).to include('delivery' => true, 'override_timestamps' => true)
    expect(sender.statuses.where(reblog_of_id: status.id)).to be_empty

    allow(DistributionWorker).to receive(:perform_async).and_return('job-id')
    travel 301.seconds do
      Reboost::RemoteApplyWorker.new.perform(hold.id)
      boost = sender.statuses.find_by!(reblog_of_id: status.id)
      expect(boost.uri).to eq 'https://example.com/announce/b'
      expect(boost.created_at).to be_within(2.seconds).of(newer)
      expect(boost.id >> 16).to be > (newer.to_i * 1000)
      expect(Notification.where(account: status.account, from_account: sender, activity: boost, type: :reblog)).to exist
      expect(DistributionWorker).to have_received(:perform_async).with(boost.id)
    end
  end

  it 'applies a held Announce after the enqueue failed and the same id is delivered again' do
    calls = 0
    allow(Reboost::RemoteApplyWorker).to receive(:perform_at).and_wrap_original do |method, *args|
      calls += 1
      raise Redis::BaseConnectionError if calls == 1

      method.call(*args)
    end

    announce('https://example.com/announce/a', 1.minute.ago.iso8601)
    expect { announce('https://example.com/announce/b', Time.current.iso8601) }.to raise_error(Redis::BaseConnectionError)
    hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
    expect(hold.apply_enqueued_at).to be_nil

    announce('https://example.com/announce/b', Time.current.iso8601)
    expect(hold.reload.apply_enqueued_at).to be_present

    travel 301.seconds do
      Reboost::RemoteApplyWorker.new.perform(hold.id)
      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/b'
    end
  end

  it 'enqueues a hold the scheduler finds with no apply timestamp' do
    allow(Reboost::RemoteApplyWorker).to receive(:perform_at).and_raise(Redis::BaseConnectionError)
    announce('https://example.com/announce/a', 1.minute.ago.iso8601)
    expect { announce('https://example.com/announce/b', Time.current.iso8601) }.to raise_error(Redis::BaseConnectionError)
    hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)

    allow(Reboost::RemoteApplyWorker).to receive(:perform_at).and_call_original
    Scheduler::ReboostDeliveryScheduler.new.perform
    expect(hold.reload.apply_enqueued_at).to be_present

    travel 301.seconds do
      Reboost::RemoteApplyWorker.new.perform(hold.id)
      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/b'
    end
  end

  it 'keeps the hold when removal is still locked at apply time' do
    Fabricate(:user, account: status.account)
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)
    published = Time.current.iso8601
    described_class.new(announce_json('https://example.com/announce/b', published), sender, delivery: true, override_timestamps: true).perform
    hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
    blocked = true
    allow(DistributionWorker).to receive(:perform_async).and_return('job-id')
    allow_any_instance_of(RemoveStatusService).to receive(:call).and_wrap_original do |method, *args, **kwargs|
      raise Mastodon::RaceConditionError if blocked

      method.call(*args, **kwargs)
    end

    travel 301.seconds do
      Reboost::RemoteApplyWorker.new.perform(hold.id)
      expect(RemoteReboostHold.find_by(id: hold.id)&.activity_uri).to eq 'https://example.com/announce/b'
      expect(hold.reload.apply_enqueued_at).to be_present
      expect(sender.statuses.where(reblog_of_id: status.id).pick(:uri)).to eq 'https://example.com/announce/a'

      blocked = false
      Reboost::RemoteApplyWorker.new.perform(hold.id)
      boost = sender.statuses.find_by!(reblog_of_id: status.id)
      expect(boost.uri).to eq 'https://example.com/announce/b'
      expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
      expect(Notification.where(account: status.account, from_account: sender, activity: boost, type: :reblog)).to exist
      expect(DistributionWorker).to have_received(:perform_async).with(boost.id)
      expect(RemoteReboostHold.find_by(id: hold.id)).to be_nil
    end
  end

  it 'keeps each Announce id on its own delivery and inboxes' do
    inbox_x = Fabricate(:account)
    inbox_y = Fabricate(:account)
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)
    published = Time.current.iso8601
    newer = 1.second.from_now.iso8601

    described_class.new(announce_json('https://example.com/announce/b', published), sender, delivery: true, override_timestamps: true, delivered_to_account_id: inbox_x.id).perform
    described_class.new(announce_json('https://example.com/announce/b', published), sender, delivery: true, override_timestamps: true, delivered_to_account_id: inbox_y.id).perform
    described_class.new(announce_json('https://example.com/announce/b', published), sender, delivery: false).perform

    hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
    expect(hold.activity_uri).to eq 'https://example.com/announce/b'
    expect(hold.delivery_options['delivery']).to be true
    expect(hold.delivery_options['delivered_to_account_ids']).to contain_exactly(inbox_x.id, inbox_y.id)

    described_class.new(announce_json('https://example.com/announce/c', newer), sender, delivery: false).perform

    expect(hold.reload.activity_uri).to eq 'https://example.com/announce/c'
    expect(hold.delivery_options['delivery']).to be false
    expect(hold.delivery_options['delivered_to_account_ids']).to eq []

    travel 301.seconds do
      Reboost::RemoteApplyWorker.new.perform(hold.id)
    end

    boost = sender.statuses.find_by!(reblog_of_id: status.id)
    expect(boost.uri).to eq 'https://example.com/announce/c'
    expect(boost.mentions.where(account_id: [inbox_x.id, inbox_y.id])).to be_empty
  end

  it 'upgrades a held fetch when the same Announce arrives as a delivery' do
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)
    published = Time.current.iso8601
    announce('https://example.com/announce/b', published)
    hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
    expect(hold.delivery_options['delivery']).to eq false

    described_class.new(announce_json('https://example.com/announce/b', published), sender, delivery: true, override_timestamps: true).perform

    expect(hold.reload.delivery_options).to include('delivery' => true, 'override_timestamps' => true)
    expect(hold.activity_uri).to eq 'https://example.com/announce/b'
  end

  context 'when replacing an Announce' do
    let(:first_uri) { 'https://example.com/announce/a' }
    let(:next_uri) { 'https://example.com/announce/b' }

    def undo(object)
      ActivityPub::Activity::Undo.new({
        id: 'https://example.com/undo/a',
        type: 'Undo',
        actor: sender.uri,
        object: object,
      }.with_indifferent_access, sender).perform
    end

    it 'only reuses a group dereference for that exact held activity' do
      sender.update!(actor_type: 'Group')
      status.update!(visibility: :private)
      ReboostCooldown.stamp!(sender.id, status.id)
      activity = described_class.new(announce_json(first_uri, Time.current.iso8601), sender)
      allow(activity).to receive(:dereferenced?).and_return(true)
      activity.perform
      hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)

      expect(announce(next_uri, 1.minute.from_now.iso8601)).to be_nil
      travel 301.seconds do
        Reboost::RemoteApplyWorker.new.perform(hold.id)
        expect(sender.statuses.find_by!(reblog: status).uri).to eq first_uri
      end
    end

    it 'replaces an expired but undiscarded wrapper without reviving it' do
      first = announce(first_uri, 10.minutes.ago.iso8601)
      first.update!(expired_at: Time.current)
      expect(announce(first_uri, Time.current.iso8601)).to be_nil
      expect(announce(next_uri, Time.current.iso8601)).to be_nil
      travel 301.seconds do
        announce(next_uri, Time.current.iso8601)
        expect(Status.include_expired.where(account: sender, reblog: status).pluck(:uri)).to eq [next_uri]
        expect(status.reload.reblogs_count).to eq 1
      end
    end

    it 'does not mark notifications or fanout complete on a fetch interrupted before consumption' do
      Fabricate(:user, account: status.account)
      json = announce_json(first_uri, Time.current.iso8601)
      fetch = described_class.new(json, sender, delivery: false)
      allow(fetch).to receive(:consume_open_hold!).and_raise(Redis::BaseConnectionError)
      expect { fetch.perform }.to raise_error(Redis::BaseConnectionError)
      wrapper = sender.statuses.find_by!(reblog: status)
      hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
      expect(hold.delivery_options['distribution_enqueued_at']).to be_nil
      expect(hold.delivery_options['notified_at']).to be_nil

      expect(DistributionWorker).to receive(:perform_async).with(wrapper.id).once.and_return('jid')
      described_class.new(json, sender, delivery: true, override_timestamps: true).perform
      expect(Notification.where(account: status.account, activity: wrapper, type: :reblog).count).to eq 1
      expect(RemoteReboostHold.exists?(hold.id)).to be false
    end

    it 'retries an additional inbox when enqueue failed after saving the silent mention' do
      inbox = Fabricate(:account)
      inbox.follow!(sender)
      json = announce_json(first_uri, Time.current.iso8601)
      first = described_class.new(json, sender, delivery: true, override_timestamps: true)
      allow(first).to receive(:consume_open_hold!).and_raise(Redis::BaseConnectionError)
      expect(DistributionWorker).to receive(:perform_async).once.and_return('jid')
      expect { first.perform }.to raise_error(Redis::BaseConnectionError)
      wrapper = sender.statuses.find_by!(reblog: status)
      expect(FeedInsertWorker).to receive(:perform_async).with(wrapper.id, inbox.id, 'home').twice.and_return(nil, 'jid')

      expect do
        described_class.new(json, sender, delivery: true, delivered_to_account_id: inbox.id).perform
      end.to raise_error(Reboost::DeliveryResume::EnqueueRejected)
      expect(wrapper.mentions.where(account_id: inbox.id, silent: true)).to exist
      hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
      Reboost::RemoteApplyWorker.new.perform(hold.id)
      expect(RemoteReboostHold.exists?(hold.id)).to be false
    end

    it 'does not turn a time of day into a later publication date' do
      first = announce(first_uri, 1.day.ago.iso8601)
      travel 301.seconds do
        announce(next_uri, '12:00')
        expect(sender.statuses.find_by!(reblog: status)).to eq first
        expect(ReboostAnnounceState.superseded?(sender.id, next_uri)).to be true
      end
    end

    it 'compares even a redelivered hold with the last accepted publication after Undo' do
      announce(first_uri, 1.minute.ago.iso8601)
      undo(first_uri)
      older = 2.minutes.ago
      json = announce_json(next_uri, older.iso8601)
      hold = RemoteReboostHold.create!(account: sender, reblog_of: status, activity_uri: next_uri,
                                       published_at: older, available_at: Time.current, payload: json)
      travel 301.seconds do
        announce(next_uri, Time.current.iso8601)
        expect(sender.statuses.where(reblog: status)).not_to exist
        expect(ReboostAnnounceState.superseded?(sender.id, next_uri)).to be true
        expect(RemoteReboostHold.exists?(hold.id)).to be false
      end
    end

    it 'preserves the earlier hold and its eligibility if storing a newer replacement fails' do
      announce(first_uri, 10.minutes.ago.iso8601)
      announce(next_uri, 1.minute.ago.iso8601)
      original_hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
      allow(RemoteReboostHold).to receive(:create!).and_raise(ActiveRecord::RecordInvalid)
      travel 301.seconds do
        expect { announce('https://example.com/announce/c', Time.current.iso8601) }.to raise_error(ActiveRecord::RecordInvalid)
        expect(original_hold.reload.activity_uri).to eq next_uri
        expect(ReboostAnnounceState.superseded?(sender.id, next_uri)).to be false
      end
    end

    it 'uses the same original and cooldown for an Announce of a public wrapper' do
      wrapper = Fabricate(:status, account: Fabricate(:account, domain: 'wrappers.example'), uri: 'https://wrappers.example/announces/1', reblog: status, visibility: :public)
      json = announce_json(first_uri, 1.minute.ago.iso8601)
      json['object'] = ActivityPub::TagManager.instance.uri_for(wrapper)
      described_class.new(json, sender).perform
      expect(sender.statuses.find_by!(reblog: status).uri).to eq first_uri
      announce(next_uri, Time.current.iso8601)
      expect(RemoteReboostHold.find_by!(account: sender, reblog_of: status).activity_uri).to eq next_uri
    end

    it 'rejects a public wrapper when the original cannot be announced' do
      status.update!(visibility: :private)
      wrapper = Fabricate(:status, account: Fabricate(:account, domain: 'wrappers.example'), uri: 'https://wrappers.example/announces/1', reblog: status, visibility: :public)
      json = announce_json(first_uri, 1.minute.ago.iso8601)
      json['object'] = ActivityPub::TagManager.instance.uri_for(wrapper)
      expect(described_class.new(json, sender).perform).to be_nil
      expect(sender.statuses.where(reblog: status)).not_to exist
    end

    it 'leaves the feed untouched when the replacement state fails to commit' do
      first = announce(first_uri, 10.minutes.ago.iso8601)
      allow(ReboostAnnounceState).to receive(:remember_current!).and_raise(ActiveRecord::RecordInvalid)
      expect_any_instance_of(RemoveStatusService).not_to receive(:remove_from_followers)
      travel 301.seconds do
        expect { announce(next_uri, Time.current.iso8601) }.to raise_error(ActiveRecord::RecordInvalid)
        expect(sender.statuses.find_by!(reblog: status)).to eq first
      end
    end

    it 'resumes old feed cleanup before fanout if Redis failed after the replacement committed' do
      first = announce(first_uri, 10.minutes.ago.iso8601)
      blocked = true
      allow_any_instance_of(RemoveStatusService).to receive(:remove_from_followers).and_wrap_original do |method|
        raise Redis::BaseConnectionError if blocked

        method.call
      end
      allow(DistributionWorker).to receive(:perform_async).and_return('jid')

      travel 301.seconds do
        json = announce_json(next_uri, Time.current.iso8601)
        expect { described_class.new(json, sender, delivery: true, override_timestamps: true).perform }.to raise_error(Redis::BaseConnectionError)
        hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
        expect(hold.delivery_options['previous_status_id']).to eq first.id
        expect(DistributionWorker).not_to have_received(:perform_async)
        blocked = false
        Reboost::RemoteApplyWorker.new.perform(hold.id)
        replacement = sender.statuses.find_by!(reblog: status)
        expect(replacement.uri).to eq next_uri
        expect(DistributionWorker).to have_received(:perform_async).with(replacement.id).once
        expect(Status.unscoped.exists?(first.id)).to be false
        expect(status.reload.reblogs_count).to eq 1
      end
    end

    it 'preserves both the current and the queued boost on an invalid audience or conflicting URI' do
      first = announce(first_uri, 10.minutes.ago.iso8601)
      announce(next_uri, 5.minutes.ago.iso8601)
      invalid = announce_json('https://example.com/announce/c', Time.current.iso8601)
      invalid['to'] = 'https://remote.example/unknown'
      described_class.new(invalid, sender).perform

      travel 301.seconds do
        described_class.new(invalid, sender).perform
        announce(status.reload.uri, Time.current.iso8601)
        expect(sender.statuses.find_by!(reblog: status)).to eq first
        expect(RemoteReboostHold.find_by!(account: sender, reblog_of: status).activity_uri).to eq next_uri
      end
    end

    def notice_for(wrapper)
      Notification.find_or_create_by!(activity: wrapper, account: status.account, from_account: sender, type: 'reblog')
    end

    it 'retires the old notice before feed cleanup, even if removal has to retry' do
      first = announce(first_uri, 1.minute.ago.iso8601)
      notice = notice_for(first)
      allow(StatusPin).to receive(:find_by).and_raise(Mastodon::RaceConditionError)

      expect { undo(first_uri) }.to raise_error(Mastodon::RaceConditionError)
      expect(Status.unscoped.find(first.id)).to be_discarded
      expect(Notification.exists?(notice.id)).to be false

      allow(StatusPin).to receive(:find_by).and_call_original
      undo(first_uri)
      expect(Status.unscoped.exists?(first.id)).to be false
    end

    it 'retires legacy notices on a preserved wrapper and keeps other activities intact' do
      first = announce(first_uri, 1.minute.ago.iso8601)
      notice = notice_for(first)
      notice.update_column(:type, nil)
      unrelated = Notification.create!(activity: first, account: sender, from_account: status.account, type: 'update')
      Fabricate(:report, account: status.account, target_account: sender, status_ids: [first.id])

      2.times { undo(first_uri) }

      expect(Status.unscoped.find(first.id)).to be_discarded
      expect(Notification.exists?(notice.id)).to be false
      expect(Notification.exists?(unrelated.id)).to be true
    end

    it 'keeps a replacement notice through a late Undo for the retained old id' do
      first = announce(first_uri, 10.minutes.ago.iso8601)
      old_notice = notice_for(first)
      Fabricate(:report, account: status.account, target_account: sender, status_ids: [first.id])
      travel(301.seconds) { announce(next_uri, Time.current.iso8601) }
      new_notice = notice_for(sender.statuses.find_by!(uri: next_uri))

      expect(Notification.exists?(old_notice.id)).to be false
      undo(first_uri)
      expect(Notification.exists?(new_notice.id)).to be true
    end

    it 'rolls back the discard when saving the replacement fails' do
      first = announce(first_uri, 10.minutes.ago.iso8601)
      old_notice = notice_for(first)
      allow(Status).to receive(:create!).and_raise(ActiveRecord::RecordInvalid)

      travel 301.seconds do
        expect { announce(next_uri, Time.current.iso8601) }.to raise_error(ActiveRecord::RecordInvalid)
      end

      expect(sender.statuses.find_by!(reblog: status)).to eq first
      expect(Notification.exists?(old_notice.id)).to be true
      expect(ReboostAnnounceState.current_for(sender.id, status.id).uri).to eq first_uri
    end

    it 'rejects unseen stale, equal and undated activities even after Undo and cooldown' do
      published = 1.minute.ago.iso8601
      announce(first_uri, published)
      undo(first_uri)
      announce(next_uri, 3.minutes.ago.iso8601)
      expect(RemoteReboostHold.where(account: sender, reblog_of: status)).to be_empty

      travel 301.seconds do
        announce('https://example.com/announce/c', published)
        announce('https://example.com/announce/d', nil)
        expect(sender.statuses.where(reblog: status)).to be_empty
      end
    end

    it 'remembers an unknown reference Undo independently of the short-lived deletion key' do
      undo(first_uri)
      expect(ReboostAnnounceState.superseded?(sender.id, first_uri)).to be true
      activity = described_class.new(announce_json(first_uri, Time.current.iso8601), sender)
      allow(activity).to receive(:delete_arrived_first?).and_return(false)
      expect(activity.perform).to be_nil
      expect(sender.statuses.where(reblog: status)).to be_empty
    end

    it 'does not let a legacy atomUri alias remove a replacement' do
      announce(first_uri, 10.minutes.ago.iso8601)

      travel 301.seconds do
        replacement = announce(next_uri, Time.current.iso8601)
        undo(id: first_uri, type: 'Announce', object: object_uri, atomUri: next_uri)
        expect(sender.statuses.find_by!(reblog: status)).to eq replacement
      end
    end

    it 'rechecks suspension when applying a held boost of a local post' do
      first = announce(first_uri, 10.minutes.ago.iso8601)
      announce(next_uri, Time.current.iso8601)
      hold = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
      sender.update_column(:suspended_at, Time.current)

      travel 301.seconds do
        Reboost::RemoteApplyWorker.new.perform(hold.id)
        expect(sender.statuses.find_by!(reblog: status)).to eq first
        expect(RemoteReboostHold.exists?(hold.id)).to be false
      end
    end

    it 'refuses to share a held id or apply an embedded Undo to a different original' do
      other = Fabricate(:status)
      other_uri = ActivityPub::TagManager.instance.uri_for(other)
      first = announce(first_uri, 1.minute.ago.iso8601)
      announce(next_uri, Time.current.iso8601)
      conflicting = announce_json(next_uri, Time.current.iso8601).merge('object' => other_uri)
      expect(described_class.new(conflicting, sender).perform).to be_nil
      undo(id: first_uri, type: 'Announce', object: other_uri)
      undo(id: next_uri, type: 'Announce', object: other_uri)
      expect(sender.statuses.find_by!(reblog: status)).to eq first
      expect(sender.statuses.where(reblog: other)).to be_empty
      expect(RemoteReboostHold.find_by!(account: sender).activity_uri).to eq next_uri
    end

    it 'rejects expired embedded objects and activities that expire before the hold is due' do
      first = announce(first_uri, 10.minutes.ago.iso8601)
      embedded = announce_json('https://example.com/announce/expired', 2.minutes.ago.iso8601)
      embedded['object'] = { id: object_uri, type: 'Note', expiry: 1.minute.ago.iso8601 }
      expect(described_class.new(embedded, sender).perform).to be_nil
      expect(RemoteReboostHold.where(account: sender)).to be_empty

      expiring = announce_json(next_uri, Time.current.iso8601).merge('expiry' => 2.minutes.from_now.iso8601)
      described_class.new(expiring, sender).perform
      hold = RemoteReboostHold.find_by!(account: sender)
      travel 301.seconds do
        Reboost::RemoteApplyWorker.new.perform(hold.id)
        expect(sender.statuses.find_by!(reblog: status)).to eq first
        expect(RemoteReboostHold.exists?(hold.id)).to be false
      end
    end

    it 'finishes an interrupted Undo even if discard already hid the wrapper' do
      first = announce(first_uri, 1.minute.ago.iso8601)
      first.discard!
      undo(first_uri)
      expect(Status.unscoped.exists?(first.id)).to be false
      expect(status.reload.reblogs_count).to eq 0
    end

    it 'releases the count on a retained report only once across Undo retries' do
      first = announce(first_uri, 1.minute.ago.iso8601)
      Fabricate(:report, account: status.account, target_account: sender, status_ids: [first.id])
      2.times { undo(first_uri) }
      expect(Status.unscoped.find(first.id).discarded?).to be true
      expect(Reboost::RetainedCount.released?(first.id)).to be true
      expect(status.reload.reblogs_count).to eq 0
    end

    it 'recovers overdue jobs after the lease and isolates a rejected enqueue from other rows' do
      other = Fabricate(:status)
      payload = announce_json(next_uri, Time.current.iso8601)
      allow(Reboost::RemoteApplyWorker).to receive(:perform_at).and_return(nil)
      expect do
        RemoteReboostHold.store!(sender.id, status.id, next_uri, Time.current, payload, Time.current)
      end.to raise_error(Reboost::DeliveryResume::EnqueueRejected)
      rejected = RemoteReboostHold.find_by!(account: sender, reblog_of: status)
      expect(rejected.apply_enqueued_at).to be_nil
      due = RemoteReboostHold.create!(account: sender, reblog_of: other, activity_uri: first_uri, payload: payload,
                                     available_at: 7.minutes.ago, apply_enqueued_at: 6.minutes.ago)
      allow(Reboost::RemoteApplyWorker).to receive(:perform_at).with(anything, due.id).and_return('job-id')
      RemoteReboostHold.schedule_outstanding!
      expect(rejected.reload.apply_enqueued_at).to be_nil
      expect(due.reload.apply_enqueued_at).to be_within(5.seconds).of(Time.current)
    end

    it 'commits the original cooldown before fanout and finishes that delivery before holding the next id' do
      Fabricate(:user, account: status.account)
      json = announce_json(first_uri, 1.minute.ago.iso8601)
      allow(DistributionWorker).to receive(:perform_async).and_return(nil)
      expect do
        described_class.new(json, sender, delivery: true, override_timestamps: true).perform
      end.to raise_error(Reboost::DeliveryResume::EnqueueRejected)
      first = sender.statuses.find_by!(reblog: status)
      stamp = ReboostCooldown.find_by!(account: sender, status: status).boosted_at
      expect(ReboostAnnounceState.current_for(sender.id, status.id).uri).to eq first_uri
      expect(RemoteReboostHold.find_by!(account: sender).activity_uri).to eq first_uri

      expect(DistributionWorker).to receive(:perform_async).with(first.id).once.and_return('job-id')
      travel 60.seconds do
        announce(next_uri, Time.current.iso8601)
        expect(sender.statuses.find_by!(reblog: status)).to eq first
        expect(ReboostCooldown.find_by!(account: sender, status: status).boosted_at).to eq stamp
        expect(RemoteReboostHold.find_by!(account: sender).activity_uri).to eq next_uri
      end
    end

    it 'resumes the first fanout after failure and adds a new inbox to the saved wrapper' do
      Fabricate(:user, account: status.account)
      first_inbox = Fabricate(:account)
      second_inbox = Fabricate(:account)
      json = announce_json(first_uri, Time.current.iso8601)
      allow(DistributionWorker).to receive(:perform_async).and_raise(Redis::BaseConnectionError)
      expect do
        described_class.new(json, sender, delivery: true, override_timestamps: true, delivered_to_account_id: first_inbox.id).perform
      end.to raise_error(Redis::BaseConnectionError)
      saved = sender.statuses.find_by!(reblog: status)

      expect(DistributionWorker).to receive(:perform_async).with(saved.id).once.and_return('job-id')
      described_class.new(json, sender, delivery: true, override_timestamps: true, delivered_to_account_id: second_inbox.id).perform

      expect(sender.statuses.find_by!(reblog: status)).to eq saved
      expect(saved.reload.mentions.where(silent: true).pluck(:account_id)).to contain_exactly(first_inbox.id, second_inbox.id)
      expect(Notification.where(account: status.account, from_account: sender, activity: saved, type: :reblog).count).to eq 1
      expect(ReboostAnnounceState.current_for(sender.id, status.id).uri).to eq first_uri
      expect(ReboostCooldown.remaining_seconds(sender.id, status.id)).to be_positive
      expect(RemoteReboostHold.where(account: sender, reblog_of: status)).to be_empty
    end
  end

  it 'keeps another actor independent and does not consult enable_reboost' do
    other = Fabricate(:account, uri: 'https://other.example/actor', domain: 'other.example', followers_url: 'http://other.example/followers')
    Fabricate(:account).follow!(other)
    announce('https://example.com/announce/a', 10.minutes.ago.iso8601)
    described_class.new({
      id: 'https://other.example/announce/a',
      type: 'Announce',
      actor: other.uri,
      published: Time.current.iso8601,
      object: object_uri,
      to: other.followers_url,
    }.with_indifferent_access, other).perform

    expect(sender.statuses.where(reblog_of_id: status.id).count).to eq 1
    expect(other.statuses.where(reblog_of_id: status.id).count).to eq 1
    expect(sender.user).to be_nil
  end
end
