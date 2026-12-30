# frozen_string_literal: true

require 'rails_helper'
require 'erb'
require 'fugit'

RSpec.describe 'Sidekiq scheduler', type: :request do
  it 'loads the configured scheduler workers and their timing rules' do
    config = YAML.safe_load(ERB.new(Rails.root.join('config/sidekiq.yml').read).result, permitted_classes: [Symbol])
    scheduler = config.fetch(:scheduler)
    expect(scheduler.fetch(:listened_queues_only)).to be(true)
    schedule = scheduler.fetch(:schedule)
    expect(schedule).to include('scheduled_statuses_scheduler', 'follow_import_dispatch_scheduler')

    schedule.each do |name, job|
      expect(job.fetch('class').constantize).to respond_to(:perform_async), name
      expect(job.fetch('queue')).to eq('scheduler'), name
      rule = job.slice('cron', 'every', 'interval')
      expect(rule.size).to eq(1), name
      parser = rule.key?('cron') ? Fugit::Cron : Fugit::Duration
      expect(parser.parse(rule.values.first)).not_to be_nil, name
    end
  end

  it 'keeps anonymous requests out of the recurring jobs UI' do
    get '/sidekiq/recurring-jobs'
    expect(response.status).to be_in([302, 401, 403, 404])
  end
end
