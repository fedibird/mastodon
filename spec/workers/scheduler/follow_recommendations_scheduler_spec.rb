# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Scheduler::FollowRecommendationsScheduler do
  subject(:refresh) { described_class.new.perform }

  def row(id, rank, language)
    { 'account_id' => id, 'rank' => BigDecimal(rank.to_s), 'language' => language }
  end

  before do
    stub_const('Scheduler::FollowRecommendationsScheduler::SET_SIZE', 3)
    allow(I18n).to receive(:available_locales).and_return(%i(en ja fr))
    allow(FollowRecommendationQuery).to receive(:call).and_return(rows)
    redis.zadd('follow_recommendations:ja', 1, '999')
  end

  let(:rows) do
    [row(1, 1.9, 'en'), row(2, 1.8, 'ja'), row(3, 1.7, nil), row(4, 1.6, 'ja'),
     row(5, 1.5, 'en'), row(6, 1.4, 'en'), row(7, 1.3, 'en')]
  end

  it 'prefers local matches, caps each set, fills without duplicates and preserves scores' do
    expect(AccountSummary).not_to receive(:refresh)
    expect(FollowRecommendation).not_to receive(:refresh)
    refresh

    expect(redis.zrevrange('follow_recommendations:en', 0, -1)).to eq(%w(1 5 6))
    expect(redis.zrevrange('follow_recommendations:ja', 0, -1, with_scores: true)).to eq([['1', 1.9], ['2', 1.8], ['4', 1.6]])
    expect(redis.zrevrange('follow_recommendations:fr', 0, -1)).to eq(%w(1 2 3))
  end

  it 'rechecks suppressions after the query and after replacement' do
    allow(FollowRecommendationSuppression).to receive(:pluck).with(:account_id).and_return([1], [1, 2])
    refresh

    expect(redis.zrevrange('follow_recommendations:fr', 0, -1)).to eq(%w(3 4))
    expect(redis.zrevrange('follow_recommendations:ja', 0, -1)).to eq(%w(3 4))
  end

  it 'removes stale entries on an empty successful result' do
    allow(FollowRecommendationQuery).to receive(:call).and_return([])
    refresh

    expect(redis.zcard('follow_recommendations:ja')).to eq(0)
  end

  it 'keeps the previous set if the query fails' do
    allow(FollowRecommendationQuery).to receive(:call).and_raise(ActiveRecord::StatementInvalid)
    expect { refresh }.to raise_error(ActiveRecord::StatementInvalid)
    expect(redis.zrange('follow_recommendations:ja', 0, -1)).to eq(%w(999))
  end
end
