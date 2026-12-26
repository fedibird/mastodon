# frozen_string_literal: true

class Admin::OnlineActivityChart
  HOURS = [1, 6, 24].freeze

  attr_reader :hours, :start_minute, :stop_minute, :rows

  def initialize(hours:, before:, now: Time.now.to_i)
    @hours = HOURS.find { |value| value.to_s == hours } || 1
    @latest = (now - 15) / 60
    @earliest = now / 60 - OnlineActivityMinute::RETENTION
    @stop_minute = before.is_a?(String) && /\A\d{1,10}\z/.match?(before) ? before.to_i.clamp(@earliest + size, @latest) : @latest
    @start_minute = stop_minute - size
    @rows = OnlineActivityMinute.where(minute: start_minute...stop_minute).order(:minute).pluck(:minute, *OnlineActivity::METRICS)
  end

  def size
    hours * 60
  end

  def previous_stop
    start_minute if start_minute > @earliest
  end

  def next_stop
    [stop_minute + size, @latest].min if stop_minute < @latest
  end

  def selected_stop
    stop_minute if stop_minute < @latest
  end
end
