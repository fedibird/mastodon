# frozen_string_literal: true

require 'rails_helper'

RSpec.describe InstancePresenter do
  let(:instance_presenter) { described_class.new }

  describe '#sample_accounts' do
    let(:cache) { ActiveSupport::Cache::MemoryStore.new }

    def listed_account(count)
      account = Fabricate(:user, approved: true, confirmed_at: Time.current).account
      account.update!(discoverable: true, followers_count: count)
      account
    end

    it 'caches only the three most popular IDs and rechecks eligibility on each read' do
      first, second, third, fourth = [40, 30, 20, 10].map { |count| listed_account(count) }
      listed_account(50).update!(discoverable: false)
      allow(Rails).to receive(:cache).and_return(cache)
      cache.write('sample_accounts', :legacy_query)
      cache.write('sample_accounts/v2', [:legacy_snapshot])

      expect(instance_presenter.sample_accounts).to eq([first, second, third])
      expect(cache.read('sample_accounts/v3')).to eq([first.id, second.id, third.id])

      fourth.update!(followers_count: 60)
      second.update!(discoverable: false)
      expect(described_class.new.sample_accounts).to eq([first, third])

      first.update!(silenced_at: Time.current)
      third.update!(suspended_at: Time.current)
      expect(described_class.new.sample_accounts).to be_empty
    end
  end

  describe '#description' do
    it 'delegates site_description to Setting' do
      Setting.site_short_description = 'Site desc'
      expect(instance_presenter.description).to eq 'Site desc'
    end
  end

  describe '#extended_description' do
    it 'delegates site_extended_description to Setting' do
      Setting.site_extended_description = 'Extended desc'
      expect(instance_presenter.extended_description).to eq 'Extended desc'
    end
  end

  describe '#email' do
    it 'delegates contact_email to Setting' do
      Setting.site_contact_email = 'admin@example.com'
      expect(instance_presenter.contact.email).to eq 'admin@example.com'
    end
  end

  describe '#account' do
    it 'returns the account for the site contact username' do
      Setting.site_contact_username = 'aaa'
      account = Fabricate(:account, username: 'aaa')
      expect(instance_presenter.contact.account).to eq(account)
    end
  end

  describe '#user_count' do
    it 'returns the number of site users' do
      Rails.cache.write 'user_count', 123

      expect(instance_presenter.user_count).to eq(123)
    end
  end

  describe '#active_user_count' do
    before do
      Rails.cache.delete('active_user_count/4')
    end

    it 'counts daily unique logins' do
      travel_to Time.utc(2026, 9, 21, 12, 0, 0) do
        tracker = ActivityTracker.new('activity:logins', :unique)
        tracker.add(1, Time.utc(2026, 9, 20, 9, 0, 0))
        tracker.add(2, Time.utc(2026, 9, 19, 9, 0, 0))
        tracker.add(1, Time.utc(2026, 9, 19, 10, 0, 0))

        expect(instance_presenter.active_user_count).to eq 2
      end
    end

    it 'counts a legacy weekly login key' do
      travel_to Time.utc(2026, 9, 21, 12, 0, 0) do
        redis.pfadd("activity:logins:#{Date.new(2026, 9, 20).cweek}", 9)

        expect(instance_presenter.active_user_count).to eq 1
      end
    end
  end

  describe '#status_count' do
    it 'returns the number of local statuses' do
      Rails.cache.write 'local_status_count', 234

      expect(instance_presenter.status_count).to eq(234)
    end
  end

  describe '#domain_count' do
    it 'returns the number of known domains' do
      Rails.cache.write 'distinct_domain_count', 345

      expect(instance_presenter.domain_count).to eq(345)
    end
  end

  describe '#version' do
    it 'returns string' do
      expect(instance_presenter.version).to be_a String
    end
  end

  describe '#fedibird_capabilities' do
    it 'includes filter_v2' do
      expect(instance_presenter.fedibird_capabilities).to include(:filter_v2)
    end

    it 'serializes filter_v2 as a JSON string' do
      expect(JSON.parse(instance_presenter.fedibird_capabilities.to_json)).to include('filter_v2')
    end
  end

  describe '#source_url' do
    context 'with the GITHUB_REPOSITORY env variable set' do
      around do |example|
        ClimateControl.modify GITHUB_REPOSITORY: 'other/repo', SOURCE_BASE_URL: nil, SOURCE_TAG: nil do
          example.run
        end
      end

      it 'uses the env variable to build a repo URL' do
        expect(instance_presenter.source_url).to eq('https://github.com/other/repo')
      end
    end

    context 'without the GITHUB_REPOSITORY env variable set' do
      around do |example|
        ClimateControl.modify GITHUB_REPOSITORY: nil, SOURCE_BASE_URL: nil, SOURCE_TAG: nil do
          example.run
        end
      end

      it 'defaults to the Fedibird repository URL' do
        expect(instance_presenter.source_url).to eq('https://github.com/fedibird/mastodon')
      end
    end
  end

  describe '#thumbnail' do
    it 'returns SiteUpload' do
      thumbnail = Fabricate(:site_upload, var: 'thumbnail')
      expect(instance_presenter.thumbnail).to eq(thumbnail)
    end
  end

  describe '#mascot' do
    it 'returns SiteUpload' do
      mascot = Fabricate(:site_upload, var: 'mascot')
      expect(instance_presenter.mascot).to eq(mascot)
    end
  end
end
