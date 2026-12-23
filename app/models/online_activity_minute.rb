# frozen_string_literal: true

class OnlineActivityMinute < ApplicationRecord
  self.primary_key = :minute

  RETENTION = 30 * 24 * 60

  def self.enabled?
    ENV['ONLINE_ACTIVITY_HISTORY'] == 'true'
  end
end
