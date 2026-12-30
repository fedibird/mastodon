# frozen_string_literal: true

require 'rails_helper'
require 'erb'
require 'yaml'

RSpec.describe 'Online activity scheduler deployment configuration' do
  def schedule(deferred)
    allow(ENV).to receive(:[]).and_call_original
    allow(ENV).to receive(:[]).with('ONLINE_ACTIVITY_SCHEDULER_DEFERRED').and_return(deferred)
    config = ERB.new(Rails.root.join('config/sidekiq.yml').read).result
    YAML.safe_load(config, permitted_classes: [Symbol], aliases: true).fetch(:scheduler).fetch(:schedule)
  end

  it 'registers the minute job by default and with explicit false' do
    [nil, 'false'].each do |value|
      expect(schedule(value).fetch('online_activity_scheduler')).to eq(
        'cron' => '15 * * * * *',
        'class' => 'Scheduler::OnlineActivityScheduler',
        'include_metadata' => true,
        'queue' => 'scheduler'
      )
    end
  end

  it 'omits only this schedule entry when deployment is deferred' do
    default = schedule(nil)
    deferred = schedule('true')

    expect(deferred.keys).to match_array(default.keys - ['online_activity_scheduler'])
    expect(deferred).not_to have_key('online_activity_scheduler')
  end
end
