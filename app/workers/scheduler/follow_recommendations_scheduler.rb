# frozen_string_literal: true

class Scheduler::FollowRecommendationsScheduler
  include Sidekiq::Worker
  include Redisable

  sidekiq_options retry: 0

  # The maximum number of accounts that can be requested in one page from the
  # API is 80, and the suggestions API does not allow pagination. This number
  # leaves some room for accounts being filtered during live access
  SET_SIZE = 100

  GENERATION_KEY = 'follow_recommendations_generation'

  def perform
    # Keep the materialized views available for rollback. Build the full
    # replacement before touching Redis, including languages with no matches.
    rows = FollowRecommendationQuery.call
    suppressed = suppressed_ids.to_set
    rows.reject! { |row| suppressed.include?(row.fetch('account_id')) }

    fallback = rows.first(SET_SIZE)
    localized = rows.group_by { |row| row.fetch('language') }
    feeds = I18n.available_locales.to_h do |locale|
      local = localized.fetch(locale.to_s, []).first(SET_SIZE)
      selected = (local + fallback).uniq { |row| row.fetch('account_id') }.first(SET_SIZE)
      [key(locale), selected.map { |row| [row.fetch('rank').to_f, row.fetch('account_id')] }]
    end

    generation = SecureRandom.hex(16)
    redis.multi do |transaction|
      transaction.set(GENERATION_KEY, generation)
      feeds.each do |name, entries|
        transaction.del(name)
        transaction.zadd(name, entries) unless entries.empty?
      end
    end

    # A suppression committed during publication may have removed the account
    # from the previous feed. Reapply it to the replacement as well.
    newly_suppressed = suppressed_ids - suppressed.to_a
    return if newly_suppressed.empty?

    # A later publication owns its own suppression check. WATCH also
    # protects the interval between comparing the generation and EXEC.
    redis.watch(GENERATION_KEY) do
      if redis.get(GENERATION_KEY) == generation
        redis.multi do |transaction|
          feeds.each_key { |name| transaction.zrem(name, newly_suppressed) }
        end
      else
        redis.unwatch
      end
    end
  end

  private

  # The Rails executor may cache identical SELECTs for the entire job.
  def suppressed_ids
    FollowRecommendationSuppression.uncached { FollowRecommendationSuppression.pluck(:account_id) }
  end

  def key(locale)
    "follow_recommendations:#{locale}"
  end
end
