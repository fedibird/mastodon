# frozen_string_literal: true

require 'rails_helper'

RSpec.describe FollowRecommendationQuery do
  def candidate(**options)
    Fabricate(:account, discoverable: true, locked: false, **options)
  end

  def post(account, points, **options)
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
    post(both, 3, language: 'ja')
    post(both, 2, language: 'ja')
    post(popular, 0, language: 'en')
    post(reactions, 5, language: 'fr')
    post(too_few, 4)
    5.times do |index|
      viewer = Fabricate(:user, current_sign_in_at: 1.day.ago).account
      [both, popular, no_posts].each { |account| viewer.follow!(account) }
      viewer.follow!(too_few) if index < 4
    end
    Fabricate(:user, current_sign_in_at: 40.days.ago).account.follow!(too_few)
    post(candidate(locked: true), 10)
    post(candidate(discoverable: false), 10)
    post(candidate, 10, sensitive: true)
    suppressed = candidate
    post(suppressed, 10)
    FollowRecommendationSuppression.create!(account: suppressed)

    AccountSummary.refresh
    FollowRecommendation.refresh
    expected = FollowRecommendation.joins(:account_summary).pluck(:account_id, :rank, 'account_summaries.language')
    expect(expected.map(&:first)).to contain_exactly(both.id, popular.id, reactions.id)
    expect(described_class.call.map { |row| row.values_at('account_id', 'rank', 'language') }).to match_array(expected)
  end
end
