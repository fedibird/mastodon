# frozen_string_literal: true

class InstancePresenter < ActiveModelSerializers::Model
  include Redisable

  attributes :domain, :title, :version, :source_url,
             :description, :languages, :rules, :contact,
             :feature_quote, :fedibird_capabilities

  class ContactPresenter < ActiveModelSerializers::Model
    attributes :email, :account

    def email
      Setting.site_contact_email
    end

    def account
      username, domain = Setting.site_contact_username.strip.gsub(/\A@/, '').split('@', 2)
      domain = nil if TagManager.instance.local_domain?(domain)
      Account.find_remote(username, domain) if username.present?
    end
  end

  def contact
    ContactPresenter.new
  end

  def description
    Setting.site_short_description
  end

  def extended_description
    Setting.site_extended_description
  end

  def contact_account
    Account.find_local(Setting.site_contact_username.strip.gsub(/\A@/, ''))
  end

  def status_page_url
    Setting.status_page_url
  end

  def domain
    Rails.configuration.x.local_domain
  end

  def title
    Setting.site_title
  end

  def languages
    [I18n.default_locale]
  end

  def rules
    Rule.ordered
  end

  def user_count
    Rails.cache.fetch('user_count') { User.confirmed.joins(:account).merge(Account.without_suspended).count }
  end

  def active_user_count(weeks = 4)
    Rails.cache.fetch("active_user_count/#{weeks}") do
      ActivityTracker.new('activity:logins', :unique).sum(weeks.weeks.ago)
    end
  end

  def status_count
    Rails.cache.fetch('local_status_count') { Account.local.joins(:account_stat).sum('account_stats.statuses_count') }.to_i
  end

  def domain_count
    Rails.cache.fetch('distinct_domain_count') { Instance.count }
  end

  def sample_accounts
    # Cache only candidates. Recheck eligibility and fetch current avatars on every read.
    ids = Rails.cache.fetch('sample_accounts/v3', expires_in: 12.hours) { Account.local.discoverable.popular.limit(3).pluck(:id) }
    Account.local.discoverable.where(id: ids).popular.to_a
  end

  def version
    Mastodon::Version.to_s
  end

  def source_url
    Mastodon::Version.source_url
  end

  def thumbnail
    @thumbnail ||= Rails.cache.fetch('site_uploads/thumbnail') { SiteUpload.find_by(var: 'thumbnail') }
  end

  def mascot
    @mascot ||= Rails.cache.fetch('site_uploads/mascot') { SiteUpload.find_by(var: 'mascot') }
  end

  def favicon
    return @favicon if defined?(@favicon)

    @favicon ||= Rails.cache.fetch('site_uploads/favicon') { SiteUpload.find_by(var: 'favicon') }
  end

  def app_icon
    return @app_icon if defined?(@app_icon)

    @app_icon ||= Rails.cache.fetch('site_uploads/app_icon') { SiteUpload.find_by(var: 'app_icon') }
  end

  def feature_quote
    true
  end

  def fedibird_capabilities
    Fedibird::CapabilityCatalog.legacy
  end
end
