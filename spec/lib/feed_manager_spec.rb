require 'rails_helper'

RSpec.describe FeedManager do
  before do |example|
    unless example.metadata[:skip_stub]
      stub_const 'FeedManager::MAX_ITEMS', 10
      stub_const 'FeedManager::REBLOG_FALLOFF', 4
    end
  end

  it 'tracks at least as many statuses as reblogs', skip_stub: true do
    expect(FeedManager::REBLOG_FALLOFF).to be <= FeedManager::MAX_ITEMS
  end

  describe '#populate_home' do
    it 'loads tags for the whole followee batch before building filters' do
      viewer = Fabricate(:user).account
      author = Fabricate(:account)
      viewer.follow!(author)
      tagged = Fabricate(:status, account: author)
      tagged.tags << Fabricate(:tag)
      untagged = Fabricate(:status, account: author)
      manager = FeedManager.instance

      expect(manager).to receive(:build_crutches).once.and_wrap_original do |method, receiver_id, statuses|
        expect(statuses.map(&:id)).to contain_exactly(tagged.id, untagged.id)
        expect(statuses.map { |status| status.association(:tags).loaded? }).to all(be(true))
        method.call(receiver_id, statuses)
      end

      manager.populate_home(viewer)

      expect(redis.zrange(manager.key(:home, viewer.id), 0, -1)).to contain_exactly(tagged.id.to_s, untagged.id.to_s)
    end
  end

  describe '#key' do
    subject { FeedManager.instance.key(:home, 1) }

    it 'returns a string' do
      expect(subject).to be_a String
    end
  end

  describe '#filter?' do
    let(:alice) { Fabricate(:account, username: 'alice') }
    let(:bob)   { Fabricate(:account, username: 'bob', domain: 'example.com') }
    let(:jeff)  { Fabricate(:account, username: 'jeff') }

    context 'for home feed' do
      it 'returns false for followee\'s status' do
        status = Fabricate(:status, text: 'Hello world', account: alice)
        bob.follow!(alice)
        expect(FeedManager.instance.filter?(:home, status, bob)).to be false
      end

      it 'returns false for reblog by followee' do
        status = Fabricate(:status, text: 'Hello world', account: jeff)
        reblog = Fabricate(:status, reblog: status, account: alice)
        bob.follow!(alice)
        expect(FeedManager.instance.filter?(:home, reblog, bob)).to be false
      end

      it 'returns true for reblog by followee of blocked account' do
        status = Fabricate(:status, text: 'Hello world', account: jeff)
        reblog = Fabricate(:status, reblog: status, account: alice)
        bob.follow!(alice)
        bob.block!(jeff)
        expect(FeedManager.instance.filter?(:home, reblog, bob)).to be true
      end

      it 'returns true for reblog by followee of muted account' do
        status = Fabricate(:status, text: 'Hello world', account: jeff)
        reblog = Fabricate(:status, reblog: status, account: alice)
        bob.follow!(alice)
        bob.mute!(jeff)
        expect(FeedManager.instance.filter?(:home, reblog, bob)).to be true
      end

      it 'returns true for reblog by followee of someone who is blocking recipient' do
        status = Fabricate(:status, text: 'Hello world', account: jeff)
        reblog = Fabricate(:status, reblog: status, account: alice)
        bob.follow!(alice)
        jeff.block!(bob)
        expect(FeedManager.instance.filter?(:home, reblog, bob)).to be true
      end

      it 'returns true for reblog from account with reblogs disabled' do
        status = Fabricate(:status, text: 'Hello world', account: jeff)
        reblog = Fabricate(:status, reblog: status, account: alice)
        bob.follow!(alice, reblogs: false)
        expect(FeedManager.instance.filter?(:home, reblog, bob)).to be true
      end

      it 'returns false for reply by followee to another followee' do
        status = Fabricate(:status, text: 'Hello world', account: jeff)
        reply  = Fabricate(:status, text: 'Nay', thread: status, account: alice)
        bob.follow!(alice)
        bob.follow!(jeff)
        expect(FeedManager.instance.filter?(:home, reply, bob)).to be false
      end

      it 'returns false for reply by followee to recipient' do
        status = Fabricate(:status, text: 'Hello world', account: bob)
        reply  = Fabricate(:status, text: 'Nay', thread: status, account: alice)
        bob.follow!(alice)
        expect(FeedManager.instance.filter?(:home, reply, bob)).to be false
      end

      it 'returns false for reply by followee to self' do
        status = Fabricate(:status, text: 'Hello world', account: alice)
        reply  = Fabricate(:status, text: 'Nay', thread: status, account: alice)
        bob.follow!(alice)
        expect(FeedManager.instance.filter?(:home, reply, bob)).to be false
      end

      it 'returns true for reply by followee to non-followed account' do
        status = Fabricate(:status, text: 'Hello world', account: jeff)
        reply  = Fabricate(:status, text: 'Nay', thread: status, account: alice)
        bob.follow!(alice)
        expect(FeedManager.instance.filter?(:home, reply, bob)).to be true
      end

      it 'returns true for the second reply by followee to a non-federated status' do
        reply        = Fabricate(:status, text: 'Reply 1', reply: true, account: alice)
        second_reply = Fabricate(:status, text: 'Reply 2', thread: reply, account: alice)
        bob.follow!(alice)
        expect(FeedManager.instance.filter?(:home, second_reply, bob)).to be true
      end

      it 'returns false for status by followee mentioning another account' do
        bob.follow!(alice)
        jeff.follow!(alice)
        status = PostStatusService.new.call(alice, text: 'Hey @jeff')
        expect(FeedManager.instance.filter?(:home, status, bob)).to be false
      end

      it 'returns true for status by followee mentioning blocked account' do
        bob.block!(jeff)
        bob.follow!(alice)
        status = PostStatusService.new.call(alice, text: 'Hey @jeff')
        expect(FeedManager.instance.filter?(:home, status, bob)).to be true
      end

      it 'returns true for reblog of a personally blocked domain' do
        alice.block_domain!('example.com')
        alice.follow!(jeff)
        status = Fabricate(:status, text: 'Hello world', account: bob)
        reblog = Fabricate(:status, reblog: status, account: jeff)
        expect(FeedManager.instance.filter?(:home, reblog, alice)).to be true
      end

      context 'for irreversibly muted phrases' do
        it 'considers word boundaries when matching' do
          alice.custom_filters.create!(phrase: 'bob', context: %w(home), irreversible: true)
          alice.follow!(jeff)
          status = Fabricate(:status, text: 'bobcats', account: jeff)
          expect(FeedManager.instance.filter?(:home, status, alice)).to be_falsy
        end

        it 'returns true if phrase is contained' do
          alice.custom_filters.create!(phrase: 'farts', context: %w(home public), irreversible: true)
          alice.custom_filters.create!(phrase: 'pop tarts', context: %w(home), irreversible: true)
          alice.follow!(jeff)
          status = Fabricate(:status, text: 'i sure like POP TARts', account: jeff)
          expect(FeedManager.instance.filter?(:home, status, alice)).to be true
        end

        it 'matches substrings if whole_word is false' do
          alice.custom_filters.create!(phrase: 'take', context: %w(home), whole_word: false, irreversible: true)
          alice.follow!(jeff)
          status = Fabricate(:status, text: 'shiitake', account: jeff)
          expect(FeedManager.instance.filter?(:home, status, alice)).to be true
        end

        it 'returns true if phrase is contained in a poll option' do
          alice.custom_filters.create!(phrase: 'farts', context: %w(home public), irreversible: true)
          alice.custom_filters.create!(phrase: 'pop tarts', context: %w(home), irreversible: true)
          alice.follow!(jeff)
          status = Fabricate(:status, text: 'what do you prefer', poll: Fabricate(:poll, options: %w(farts POP TARts)), account: jeff)
          expect(FeedManager.instance.filter?(:home, status, alice)).to be true
        end
      end

      context 'for subscribed languages' do
        it 'returns true for a followee status in a disallowed language' do
          alice.follow!(jeff, languages: %w(en))
          status = Fabricate(:status, account: jeff, language: 'de')
          expect(FeedManager.instance.filter?(:home, status, alice)).to be true
        end

        it 'returns false for a followee status in an allowed language' do
          alice.follow!(jeff, languages: %w(de))
          status = Fabricate(:status, account: jeff, language: 'de')
          expect(FeedManager.instance.filter?(:home, status, alice)).to be false
        end

        it 'returns false when the status has no language' do
          alice.follow!(jeff, languages: %w(en))
          status = Fabricate(:status, account: jeff, language: nil)
          expect(FeedManager.instance.filter?(:home, status, alice)).to be false
        end

        it 'returns false when the follow has no language restriction' do
          alice.follow!(jeff, languages: nil)
          status = Fabricate(:status, account: jeff, language: 'de')
          expect(FeedManager.instance.filter?(:home, status, alice)).to be false
        end

        it 'returns false when the follow languages list is empty' do
          alice.follow!(jeff, languages: [])
          status = Fabricate(:status, account: jeff, language: 'de')
          expect(FeedManager.instance.filter?(:home, status, alice)).to be false
        end

        it 'filters a list timeline by follow languages' do
          alice.follow!(jeff, languages: %w(en))
          list = Fabricate(:list, account: alice)
          list.accounts << jeff
          status = Fabricate(:status, account: jeff, language: 'de')
          expect(FeedManager.instance.filter?(:list, status, list)).to be true
        end
      end
    end

    context 'for mentions feed' do
      it 'returns true for status that mentions blocked account' do
        bob.block!(jeff)
        status = PostStatusService.new.call(alice, text: 'Hey @jeff')
        expect(FeedManager.instance.filter?(:mentions, status, bob)).to be true
      end

      it 'returns true for status that replies to a blocked account' do
        status = Fabricate(:status, text: 'Hello world', account: jeff)
        reply  = Fabricate(:status, text: 'Nay', thread: status, account: alice)
        bob.block!(jeff)
        expect(FeedManager.instance.filter?(:mentions, reply, bob)).to be true
      end

      it 'returns true for status by silenced account who recipient is not following' do
        status = Fabricate(:status, text: 'Hello world', account: alice)
        alice.silence!
        expect(FeedManager.instance.filter?(:mentions, status, bob)).to be true
      end

      it 'returns false for status by followed silenced account' do
        status = Fabricate(:status, text: 'Hello world', account: alice)
        alice.silence!
        bob.follow!(alice)
        expect(FeedManager.instance.filter?(:mentions, status, bob)).to be false
      end
    end
  end

  describe '#push_to_home' do
    it 'trims timelines if they will have more than FeedManager::MAX_ITEMS' do
      account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
      status = Fabricate(:status)
      members = FeedManager::MAX_ITEMS.times.map { |count| [count, count] }
      redis.zadd("feed:home:#{account.id}", members)

      FeedManager.instance.push_to_home(account, status)

      expect(redis.zcard("feed:home:#{account.id}")).to eq FeedManager::MAX_ITEMS
    end

    context 'reblogs' do
      it 'saves reblogs of unseen statuses' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        reblogged = Fabricate(:status)
        reblog = Fabricate(:status, reblog: reblogged)

        expect(FeedManager.instance.push_to_home(account, reblog)).to be true
      end

      it 'does not save a new reblog of a recent status' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        reblogged = Fabricate(:status)
        reblog = Fabricate(:status, reblog: reblogged)

        FeedManager.instance.push_to_home(account, reblogged)

        expect(FeedManager.instance.push_to_home(account, reblog)).to be false
      end

      it 'saves a new reblog of an old status' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        reblogged = Fabricate(:status)
        reblog = Fabricate(:status, reblog: reblogged)

        FeedManager.instance.push_to_home(account, reblogged)

        # Fill the feed with intervening statuses
        FeedManager::REBLOG_FALLOFF.times do
          FeedManager.instance.push_to_home(account, Fabricate(:status))
        end

        expect(FeedManager.instance.push_to_home(account, reblog)).to be true
      end

      it 'does not save a new reblog of a recently-reblogged status' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        reblogged = Fabricate(:status)
        reblogs = 2.times.map { Fabricate(:status, reblog: reblogged) }

        # The first reblog will be accepted
        FeedManager.instance.push_to_home(account, reblogs.first)

        # The second reblog should be ignored
        expect(FeedManager.instance.push_to_home(account, reblogs.last)).to be false
      end

      it 'bounds seen history while the timeline stays inside the falloff' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        seen_key = FeedManager.instance.key(:home, account.id, 'reblogs:seen')
        originals = Array.new(FeedManager::REBLOG_FALLOFF + 2) { Fabricate(:status) }

        originals.each do |original|
          reblog = Fabricate(:status, reblog: original)
          FeedManager.instance.push_to_home(account, reblog)
          FeedManager.instance.unpush_from_home(account, reblog)
        end

        expect(redis.zcard(seen_key)).to be <= FeedManager::REBLOG_FALLOFF
        expect(redis.zscore(seen_key, originals.last.id)).to be_present
        expect(FeedManager.instance.push_to_home(account, Fabricate(:status, reblog: originals.last))).to be false
      end

      it 'keeps seen history that ties the trim cutoff' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        reblogged = Fabricate(:status)
        timeline = FeedManager.instance.key(:home, account.id)
        seen_key = FeedManager.instance.key(:home, account.id, 'reblogs:seen')
        seen_score = '100000000000000001'
        redis.zadd(timeline, seen_score, 'tied-a')
        redis.zadd(timeline, '100000000000000000', 'tied-b')
        3.times { |index| redis.zadd(timeline, (100_000_000_000_000_000 + ((index + 1) * 1000)).to_s, "newer-#{index}") }
        redis.zadd(seen_key, seen_score, reblogged.id)

        FeedManager.instance.send(:trim, :home, account.id)

        expect(redis.zscore(seen_key, reblogged.id)).to be_present
        expect(FeedManager.instance.push_to_home(account, Fabricate(:status, reblog: reblogged))).to be false
      end

      it 'does not count a tied snowflake score as a newer entry' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        reblogged = Fabricate(:status)
        timeline = FeedManager.instance.key(:home, account.id)
        seen_key = FeedManager.instance.key(:home, account.id, 'reblogs:seen')
        redis.zadd(timeline, '100000000000000000', 'tied-older')
        3.times { |index| redis.zadd(timeline, (100_000_000_000_000_000 + ((index + 1) * 1000)).to_s, "newer-#{index}") }
        redis.zadd(seen_key, '100000000000000001', reblogged.id)

        reblog = Fabricate(:status, reblog: reblogged)

        expect(FeedManager.instance.push_to_home(account, reblog)).to be false
      end

      it 'does not restore a suppressed reblog after that reblog is removed' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        reblogged = Fabricate(:status)
        visible = Fabricate(:status, reblog: reblogged)
        suppressed = Fabricate(:status, reblog: reblogged)
        timeline = FeedManager.instance.key(:home, account.id)
        extra = FeedManager.instance.key(:home, account.id, "reblogs:#{reblogged.id}")

        expect(FeedManager.instance.push_to_home(account, visible)).to be true
        expect(FeedManager.instance.push_to_home(account, suppressed)).to be false
        expect(redis.sismember(extra, suppressed.id.to_s)).to be true

        expect(FeedManager.instance.unpush_from_home(account, suppressed)).to be false
        expect(redis.sismember(extra, suppressed.id.to_s)).to be false
        suppressed.destroy!

        expect(FeedManager.instance.unpush_from_home(account, visible)).to be true
        expect(redis.zscore(timeline, suppressed.id.to_s)).to be_nil
        expect(redis.zscore(timeline, visible.id.to_s)).to be_nil
      end

      it 'does not restore a suppressed reblog removed while aggregation is off' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        reblogged = Fabricate(:status)
        visible = Fabricate(:status, reblog: reblogged)
        suppressed = Fabricate(:status, reblog: reblogged)
        timeline = FeedManager.instance.key(:home, account.id)
        extra = FeedManager.instance.key(:home, account.id, "reblogs:#{reblogged.id}")

        expect(FeedManager.instance.push_to_home(account, visible)).to be true
        expect(FeedManager.instance.push_to_home(account, suppressed)).to be false
        expect(redis.sismember(extra, suppressed.id.to_s)).to be true

        account.user.settings.aggregate_reblogs = false
        FeedManager.instance.unpush_from_home(account, suppressed)
        account.user.settings.aggregate_reblogs = true
        expect(redis.sismember(extra, suppressed.id.to_s)).to be false
        suppressed.destroy!

        expect(FeedManager.instance.unpush_from_home(account, visible)).to be true
        expect(redis.zscore(timeline, suppressed.id.to_s)).to be_nil
        expect(redis.zscore(timeline, visible.id.to_s)).to be_nil
      end

      it 'restores a snowflake-sized extra reblog id exactly' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        reblogged = Fabricate(:status)
        reblog = Fabricate(:status, reblog: reblogged)
        extra_id = '100000000000000001'

        FeedManager.instance.push_to_home(account, reblog)
        redis.sadd(FeedManager.instance.key(:home, account.id, "reblogs:#{reblogged.id}"), extra_id)

        expect(FeedManager.instance.unpush_from_home(account, reblog)).to be true

        timeline = FeedManager.instance.key(:home, account.id)
        expect(redis.zscore(timeline, extra_id)).not_to be_nil
        expect(redis.zscore(timeline, extra_id.to_f.to_i.to_s)).to be_nil
      end

      it 'keeps seen history when the original is only removed from the feed' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        author = Fabricate(:account)
        reblogged = Fabricate(:status, account: author)
        reblog = Fabricate(:status, reblog: reblogged)

        FeedManager.instance.push_to_home(account, reblog)
        FeedManager.instance.unpush_from_home(account, reblog)
        seen = "feed:home:#{account.id}:reblogs:seen"
        expect(redis.zscore(seen, reblogged.id)).to be_present

        FeedManager.instance.unmerge_from_home(author, account)

        expect(redis.zscore(seen, reblogged.id)).to be_present
      end

      it 'drops seen history when the original itself is deleted' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        reblogged = Fabricate(:status)
        reblog = Fabricate(:status, reblog: reblogged)

        FeedManager.instance.push_to_home(account, reblog)
        FeedManager.instance.unpush_from_home(account, reblog)
        seen = "feed:home:#{account.id}:reblogs:seen"
        expect(redis.zscore(seen, reblogged.id)).to be_present

        reblogged.discard
        FeedManager.instance.unpush_from_home(account, reblogged)

        expect(redis.zscore(seen, reblogged.id)).to be_nil
      end

      it 'keeps the higher seen score when an older wrapper is removed afterwards' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        reblogged = Fabricate(:status)
        timeline = FeedManager.instance.key(:home, account.id)
        seen = FeedManager.instance.key(:home, account.id, 'reblogs:seen')
        reblog_key = FeedManager.instance.key(:home, account.id, 'reblogs')
        extra = FeedManager.instance.key(:home, account.id, "reblogs:#{reblogged.id}")
        redis.zadd(timeline, '200', '200')
        redis.zadd(timeline, '100', '100')
        40.times { |index| redis.zadd(timeline, (101 + index).to_s, "between-#{index}") }

        redis.eval(FeedManager::REBLOG_SEEN_REMOVE, keys: [timeline, reblog_key, seen, extra], argv: ['200', reblogged.id.to_s])
        redis.eval(FeedManager::REBLOG_SEEN_REMOVE, keys: [timeline, reblog_key, seen, extra], argv: ['100', reblogged.id.to_s])

        expect(redis.zscore(seen, reblogged.id).to_i).to eq 200
        expect(FeedManager.instance.push_to_home(account, Fabricate(:status, reblog: reblogged))).to be false
      end

      it 'does not save a new reblog of a recently-reblogged status when previous reblog has been deleted' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        reblogged = Fabricate(:status)
        old_reblog = Fabricate(:status, reblog: reblogged)

        expect(FeedManager.instance.push_to_home(account, old_reblog)).to be true
        expect(FeedManager.instance.unpush_from_home(account, old_reblog)).to be true

        reblog = Fabricate(:status, reblog: reblogged)

        expect(FeedManager.instance.push_to_home(account, reblog)).to be false
        expect(redis.zscore("feed:home:#{account.id}", reblog.id)).to be_nil
        expect(redis.zscore("feed:home:#{account.id}:reblogs:seen", reblogged.id)).to be_present
      end

      it 'saves a reboost once the original has left the recent window' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        reblogged = Fabricate(:status)
        old_reblog = Fabricate(:status, reblog: reblogged)

        FeedManager.instance.push_to_home(account, old_reblog)
        FeedManager.instance.unpush_from_home(account, old_reblog)
        seen_score = redis.zscore(FeedManager.instance.key(:home, account.id, 'reblogs:seen'), reblogged.id).to_f
        timeline = FeedManager.instance.key(:home, account.id)
        FeedManager::REBLOG_FALLOFF.times do |index|
          score = seen_score
          (index + 1).times { score = score.next_float }
          redis.zadd(timeline, score, "later-#{index}")
        end

        reblog = Fabricate(:status, reblog: reblogged)
        expect(FeedManager.instance.push_to_home(account, reblog)).to be true
      end

      it 'saves a reboost immediately when aggregation is off' do
        user = Fabricate(:user, current_sign_in_at: Time.now.utc)
        user.settings.aggregate_reblogs = false
        account = user.account
        reblogged = Fabricate(:status)
        old_reblog = Fabricate(:status, reblog: reblogged)

        expect(FeedManager.instance.push_to_home(account, old_reblog)).to be true
        expect(FeedManager.instance.unpush_from_home(account, old_reblog)).to be true
        reblog = Fabricate(:status, reblog: reblogged)
        expect(FeedManager.instance.push_to_home(account, reblog)).to be true
      end

      it 'does not save a new reblog of a multiply-reblogged-then-unreblogged status' do
        account   = Fabricate(:account)
        reblogged = Fabricate(:status)
        reblogs = 3.times.map { Fabricate(:status, reblog: reblogged) }

        # Accept the reblogs
        FeedManager.instance.push_to_home(account, reblogs[0])
        FeedManager.instance.push_to_home(account, reblogs[1])

        # Unreblog the first one
        FeedManager.instance.unpush_from_home(account, reblogs[0])

        # The last reblog should still be ignored
        expect(FeedManager.instance.push_to_home(account, reblogs.last)).to be false
      end

      it 'saves a new reblog of a long-ago-reblogged status' do
        account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
        reblogged = Fabricate(:status)
        old = Fabricate(:status, reblog: reblogged, created_at: 2.hours.ago)

        # The first reblog will be accepted
        FeedManager.instance.push_to_home(account, old)

        # Fill the feed with intervening statuses
        FeedManager::REBLOG_FALLOFF.times do |index|
          status = Fabricate(:status, created_at: (index + 1).minutes.ago)
          expect(FeedManager.instance.push_to_home(account, status)).to be true
        end

        # The second reblog should also be accepted
        expect(FeedManager.instance.push_to_home(account, Fabricate(:status, reblog: reblogged))).to be true
      end
    end

    it "does not push when the given status's reblog is already inserted" do
      account = Fabricate(:user, current_sign_in_at: Time.now.utc).account
      reblog = Fabricate(:status)
      status = Fabricate(:status, reblog: reblog)
      FeedManager.instance.push_to_home(account, status)

      expect(FeedManager.instance.push_to_home(account, reblog)).to eq false
    end
  end

  describe '#push_to_list' do
    let(:owner) { Fabricate(:user, current_sign_in_at: Time.now.utc).account }
    let(:alice) { Fabricate(:account, username: 'alice') }
    let(:bob)   { Fabricate(:account, username: 'bob') }
    let(:eve)   { Fabricate(:account, username: 'eve') }
    let(:list)  { Fabricate(:list, account: owner) }

    before do
      owner.follow!(alice)
      owner.follow!(bob)
      owner.follow!(eve)

      list.accounts << alice
      list.accounts << bob
    end

    it "does not push when the given status's reblog is already inserted" do
      reblog = Fabricate(:status)
      status = Fabricate(:status, reblog: reblog)
      FeedManager.instance.push_to_list(list, status)

      expect(FeedManager.instance.push_to_list(list, reblog)).to eq false
    end

    context 'when replies policy is set to no replies' do
      before do
        list.replies_policy = :none
      end

      it 'pushes statuses that are not replies' do
        status = Fabricate(:status, text: 'Hello world', account: bob)
        expect(FeedManager.instance.push_to_list(list, status)).to eq true
      end

      it 'pushes statuses that are replies to list owner' do
        status = Fabricate(:status, text: 'Hello world', account: owner)
        reply  = Fabricate(:status, text: 'Nay', thread: status, account: bob)
        expect(FeedManager.instance.push_to_list(list, reply)).to eq true
      end

      it 'does not push replies to another member of the list' do
        status = Fabricate(:status, text: 'Hello world', account: alice)
        reply  = Fabricate(:status, text: 'Nay', thread: status, account: bob)
        expect(FeedManager.instance.push_to_list(list, reply)).to eq false
      end
    end

    context 'when replies policy is set to list-only replies' do
      before do
        list.replies_policy = :list
      end

      it 'pushes statuses that are not replies' do
        status = Fabricate(:status, text: 'Hello world', account: bob)
        expect(FeedManager.instance.push_to_list(list, status)).to eq true
      end

      it 'pushes statuses that are replies to list owner' do
        status = Fabricate(:status, text: 'Hello world', account: owner)
        reply  = Fabricate(:status, text: 'Nay', thread: status, account: bob)
        expect(FeedManager.instance.push_to_list(list, reply)).to eq true
      end

      it 'pushes replies to another member of the list' do
        status = Fabricate(:status, text: 'Hello world', account: alice)
        reply  = Fabricate(:status, text: 'Nay', thread: status, account: bob)
        expect(FeedManager.instance.push_to_list(list, reply)).to eq true
      end

      it 'does not push replies to someone not a member of the list' do
        status = Fabricate(:status, text: 'Hello world', account: eve)
        reply  = Fabricate(:status, text: 'Nay', thread: status, account: bob)
        expect(FeedManager.instance.push_to_list(list, reply)).to eq false
      end
    end

    context 'when replies policy is set to any reply' do
      before do
        list.replies_policy = :followed
      end

      it 'pushes statuses that are not replies' do
        status = Fabricate(:status, text: 'Hello world', account: bob)
        expect(FeedManager.instance.push_to_list(list, status)).to eq true
      end

      it 'pushes statuses that are replies to list owner' do
        status = Fabricate(:status, text: 'Hello world', account: owner)
        reply  = Fabricate(:status, text: 'Nay', thread: status, account: bob)
        expect(FeedManager.instance.push_to_list(list, reply)).to eq true
      end

      it 'pushes replies to another member of the list' do
        status = Fabricate(:status, text: 'Hello world', account: alice)
        reply  = Fabricate(:status, text: 'Nay', thread: status, account: bob)
        expect(FeedManager.instance.push_to_list(list, reply)).to eq true
      end

      it 'pushes replies to someone not a member of the list' do
        status = Fabricate(:status, text: 'Hello world', account: eve)
        reply  = Fabricate(:status, text: 'Nay', thread: status, account: bob)
        expect(FeedManager.instance.push_to_list(list, reply)).to eq true
      end
    end
  end

  describe '#merge_into_home' do
    context 'when merging into a populated feed' do
      let(:viewer) { Fabricate(:user, current_sign_in_at: Time.current).account }
      let(:author) { Fabricate(:account) }
      let(:manager) { described_class.instance }
      let(:base_id) { Mastodon::Snowflake.id_at(1.day.ago, with_random: false) }

      before do
        viewer.follow!(author)
        %i(public public unlisted private direct).each_with_index do |visibility, index|
          Fabricate(:status, account: author, visibility: visibility, id: base_id + (index.zero? ? 0 : index + 1))
        end
      end

      it 'preloads tags and keeps the newest two eligible posts for home' do
        key = manager.key(:home, viewer.id)
        redis.zadd(key, [[base_id + 1, (base_id + 1).to_s], [base_id + 6, (base_id + 6).to_s]])
        expect(manager).to receive(:build_crutches).once.and_wrap_original do |method, receiver_id, statuses, list_id|
          expect(statuses.map(&:id)).to eq([base_id + 4, base_id + 3])
          expect(statuses.map { |status| status.association(:tags).loaded? }).to all(be(true))
          method.call(receiver_id, statuses, list_id)
        end

        manager.merge_into_home(author, viewer)
      end

      it 'limits a public-only list to public posts at or above its lower bound' do
        list = Fabricate(:list, account: viewer)
        key = manager.key(:list, list.id)
        redis.zadd(key, [[base_id + 1, (base_id + 1).to_s], [base_id + 6, (base_id + 6).to_s]])

        manager.merge_into_list(author, list, public_only: true)

        expect(redis.zrange(key, 0, -1)).to eq([base_id + 1, base_id + 2, base_id + 6].map(&:to_s))
      end
    end

    it "does not push source account's statuses whose reblogs are already inserted" do
      account = Fabricate(:account, id: 0)
      reblog = Fabricate(:status)
      status = Fabricate(:status, reblog: reblog)
      FeedManager.instance.push_to_home(account, status)

      FeedManager.instance.merge_into_home(account, reblog.account)

      expect(redis.zscore("feed:home:0", reblog.id)).to eq nil
    end
  end

  describe '#unpush_from_home' do
    let(:receiver) { Fabricate(:user, current_sign_in_at: Time.now.utc).account }

    it 'leaves a reblogged status if original was on feed' do
      reblogged = Fabricate(:status)
      status    = Fabricate(:status, reblog: reblogged)

      FeedManager.instance.push_to_home(receiver, reblogged)
      FeedManager::REBLOG_FALLOFF.times { FeedManager.instance.push_to_home(receiver, Fabricate(:status)) }
      FeedManager.instance.push_to_home(receiver, status)

      # The reblogging status should show up under normal conditions.
      expect(redis.zrange("feed:home:#{receiver.id}", 0, -1)).to include(status.id.to_s)

      FeedManager.instance.unpush_from_home(receiver, status)

      # Restore original status
      expect(redis.zrange("feed:home:#{receiver.id}", 0, -1)).to_not include(status.id.to_s)
      expect(redis.zrange("feed:home:#{receiver.id}", 0, -1)).to include(reblogged.id.to_s)
    end

    it 'removes a reblogged status if it was only reblogged once' do
      reblogged = Fabricate(:status)
      status    = Fabricate(:status, reblog: reblogged)

      FeedManager.instance.push_to_home(receiver, status)

      # The reblogging status should show up under normal conditions.
      expect(redis.zrange("feed:home:#{receiver.id}", 0, -1)).to eq [status.id.to_s]

      FeedManager.instance.unpush_from_home(receiver, status)

      expect(redis.zrange("feed:home:#{receiver.id}", 0, -1)).to be_empty
    end

    it 'leaves a multiply-reblogged status if another reblog was in feed' do
      reblogged = Fabricate(:status)
      reblogs   = 3.times.map { Fabricate(:status, reblog: reblogged) }

      reblogs.each do |reblog|
        FeedManager.instance.push_to_home(receiver, reblog)
      end

      # The reblogging status should show up under normal conditions.
      expect(redis.zrange("feed:home:#{receiver.id}", 0, -1)).to eq [reblogs.first.id.to_s]

      reblogs[0...-1].each do |reblog|
        FeedManager.instance.unpush_from_home(receiver, reblog)
      end

      expect(redis.zrange("feed:home:#{receiver.id}", 0, -1)).to eq [reblogs.last.id.to_s]
    end

    it 'sends push updates' do
      status = Fabricate(:status)

      FeedManager.instance.push_to_home(receiver, status)

      allow(redis).to receive_messages(publish: nil)
      FeedManager.instance.unpush_from_home(receiver, status)

      deletion = Oj.dump(event: :delete, payload: status.id.to_s)
      expect(redis).to have_received(:publish).with("timeline:#{receiver.id}", deletion)
    end
  end

  describe '#clear_from_home' do
    let(:account)          { Fabricate(:account) }
    let(:followed_account) { Fabricate(:account) }
    let(:target_account)   { Fabricate(:account) }
    let(:status_1)         { Fabricate(:status, account: followed_account) }
    let(:status_2)         { Fabricate(:status, account: target_account) }
    let(:status_3)         { Fabricate(:status, account: followed_account, mentions: [Fabricate(:mention, account: target_account)]) }
    let(:status_4)         { Fabricate(:status, mentions: [Fabricate(:mention, account: target_account)]) }
    let(:status_5)         { Fabricate(:status, account: followed_account, reblog: status_4) }
    let(:status_6)         { Fabricate(:status, account: followed_account, reblog: status_2) }
    let(:status_7)         { Fabricate(:status, account: followed_account) }

    before do
      [status_1, status_3, status_5, status_6, status_7].each do |status|
        redis.zadd("feed:home:#{account.id}", status.id, status.id)
      end
    end

    it 'correctly cleans the home timeline' do
      FeedManager.instance.clear_from_home(account, target_account)

      expect(redis.zrange("feed:home:#{account.id}", 0, -1)).to eq [status_1.id.to_s, status_7.id.to_s]
    end
  end
end
