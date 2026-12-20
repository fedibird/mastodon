# frozen_string_literal: true

require 'rails_helper'

RSpec.describe FollowRecommendationQuery do
  def candidate(**options)
    Fabricate(:account, discoverable: true, locked: false, **options)
  end

  def create_post(account, points, **options)
    status = Fabricate(:status, account: account, **options)
    stat = StatusStat.find_or_initialize_by(status_id: status.id)
    stat.update!(emoji_reactions_count: points)
    status
  end

  it 'matches both views for candidate thresholds, mixed signals and exclusions' do
    both = candidate
    popular = candidate
    reactions = candidate
    too_few = candidate
    no_posts = candidate
    create_post(both, 3, language: 'ja')
    create_post(both, 2, language: 'ja')
    create_post(popular, 0, language: 'en')
    create_post(reactions, 5, language: 'fr')
    create_post(too_few, 4)
    5.times do |index|
      viewer = Fabricate(:user, current_sign_in_at: 1.day.ago).account
      [both, popular, no_posts].each { |account| viewer.follow!(account) }
      viewer.follow!(too_few) if index < 4
    end
    Fabricate(:user, current_sign_in_at: 40.days.ago).account.follow!(too_few)
    create_post(candidate(locked: true), 10)
    create_post(candidate(discoverable: false), 10)
    create_post(candidate, 10, sensitive: true)
    suppressed = candidate
    create_post(suppressed, 10)
    FollowRecommendationSuppression.create!(account: suppressed)

    AccountSummary.refresh
    FollowRecommendation.refresh
    expected = FollowRecommendation.joins(:account_summary).pluck(:account_id, :rank, 'account_summaries.language')
    expect(expected.map(&:first)).to contain_exactly(both.id, popular.id, reactions.id)
    expect(described_class.call.map { |row| row.values_at('account_id', 'rank', 'language') }).to match_array(expected)
  end

  it 'reflects late reactions and reversals on existing posts without relying on stat timestamps' do
    author = candidate
    post = create_post(author, 0, id: Mastodon::Snowflake.id_at(29.days.ago, with_random: false))
    create_post(author, 0)
    stat = StatusStat.find_by!(status_id: post.id)
    account_ids = -> { described_class.call.pluck('account_id') }

    expect(account_ids.call).to be_empty
    stat.update_columns(reblogs_count: 2, favourites_count: 2, emoji_reactions_count: 1)
    expect(account_ids.call).to eq([author.id])
    stat.update_columns(favourites_count: 1)
    expect(account_ids.call).to be_empty
  end

  it 'samples only the latest 20 non-deleted originals without changing the interaction window' do
    author = candidate
    base_id = Mastodon::Snowflake.id_at(2.days.ago, with_random: false)
    21.times do |i|
      create_post(author, i.zero? ? 5 : 0, id: base_id + i, language: i < 11 ? 'ja' : 'en', sensitive: i < 11)
    end
    deleted = create_post(author, 0, id: base_id + 21, language: 'ja', sensitive: true)
    deleted.update_column(:deleted_at, Time.current)
    create_post(author, 0, id: base_id + 22, reblog: Fabricate(:status), language: 'ja', sensitive: true)
    create_post(candidate, 8, id: Mastodon::Snowflake.id_at(31.days.ago, with_random: false))

    AccountSummary.refresh
    FollowRecommendation.refresh
    expected = FollowRecommendation.joins(:account_summary).pluck(:account_id, :rank, 'account_summaries.language')
    expect(expected.map(&:first)).to eq([author.id])
    expect(described_class.call.map { |row| row.values_at('account_id', 'rank', 'language') }).to eq(expected)
  end

  context 'when the query owns its snapshot' do
    self.use_transactional_tests = false

    before do
      stub_const('FollowRecommendationQuery::PARALLEL_THRESHOLD', 2)
      @authors = Array.new(4) { candidate }
      @posts = @authors.each_with_index.map do |author, index|
        create_post(author, 10 - index, language: %w(ja en de fr)[index], sensitive: index == 2)
      end
      @posts.last.update_column(:language, nil)
    end

    after do
      @posts&.each(&:destroy!)
      @authors&.each(&:destroy!)
    end

    def result
      described_class.call.map { |row| row.values_at('account_id', 'language') }
    end

    def expected
      [[@authors.first.id, 'ja'], [@authors.second.id, 'en'], [@authors.last.id, nil]]
    end

    it 'uses a shared snapshot and preserves rank order, null languages and sensitive exclusions' do
      pool = FollowRecommendation.connection_pool
      allow(pool).to receive(:checkout).and_call_original
      # Commit an edit after export, before the second reader imports the snapshot.
      expect(pool).to receive(:checkout).with(0).and_wrap_original do |checkout, timeout|
        checkout.call(timeout).tap do |connection|
          connection.execute("UPDATE statuses SET sensitive = TRUE WHERE id = #{@posts.last.id}")
        end
      end

      expect(result).to eq(expected)
      expect(@posts.last.reload.sensitive).to be(true)
    end

    it 'uses one reader for small batches' do
      stub_const('FollowRecommendationQuery::PARALLEL_THRESHOLD', 5)
      allow(FollowRecommendation.connection_pool).to receive(:checkout).and_call_original
      expect(FollowRecommendation.connection_pool).not_to receive(:checkout).with(0)

      expect(result).to eq(expected)
    end

    it 'returns the helper connection and propagates errors instead of returning a partial feed' do
      pool = FollowRecommendation.connection_pool
      allow(pool).to receive(:checkout).and_call_original
      allow(pool).to receive(:checkin).and_call_original
      expect(pool).to receive(:checkout).with(0).and_wrap_original do |checkout, timeout|
        checkout.call(timeout).tap do |connection|
          allow(connection).to receive(:select_rows).and_raise(ActiveRecord::StatementInvalid)
          expect(pool).to receive(:checkin).with(connection).and_call_original
        end
      end

      expect { result }.to raise_error(ActiveRecord::StatementInvalid)
    end

    it 'releases the exporting transaction before joining a client that cannot obtain a server slot' do
      pool = FollowRecommendation.connection_pool
      released = Queue.new
      leader = Thread.current
      listener = lambda do |*args|
        released << true if Thread.current == leader && args.last[:sql] == 'COMMIT'
      end

      allow(pool).to receive(:checkout).and_call_original
      expect(pool).to receive(:checkout).with(0).and_wrap_original do |checkout, timeout|
        checkout.call(timeout).tap do |connection|
          allow(connection).to receive(:execute).and_wrap_original do |execute, sql, *args|
            raise 'still holding the exporting transaction' unless released.pop(timeout: 8)

            execute.call(sql, *args)
          end
          expect(connection).not_to receive(:select_rows)
        end
      end

      ActiveSupport::Notifications.subscribed(listener, 'sql.active_record') do
        expect(result).to eq(expected)
      end
    end

    it 'finishes on the original connection when no second connection is available' do
      pool = FollowRecommendation.connection_pool
      allow(pool).to receive(:checkout).and_call_original
      expect(pool).to receive(:checkout).with(0).and_raise(ActiveRecord::ConnectionTimeoutError)

      expect(result).to eq(expected)
    end
  end
end
