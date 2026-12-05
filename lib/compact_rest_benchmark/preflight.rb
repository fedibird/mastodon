# frozen_string_literal: true

module CompactRestBenchmark
  class Preflight
    LOCAL_HOSTS = %w(localhost 127.0.0.1 ::1).freeze

    def self.assert!
      new.assert!
    end

    def assert!
      raise_refusal('rails_env') unless Rails.env.test?
      raise_refusal('database') unless test_database?
      raise_refusal('redis') unless local_test_redis?
      raise_refusal('storage') unless local_filesystem_storage?
    end

    private

    def test_database?
      config = ActiveRecord::Base.connection_db_config
      name = config.database.to_s
      host = config.host.to_s
      name.include?('test') && (host.empty? || LOCAL_HOSTS.include?(host))
    end

    def local_test_redis?
      return false unless ENV['REDIS_NAMESPACE'].to_s.start_with?('mastodon_test')

      url = ENV['REDIS_URL'].to_s
      return true if url.empty?

      uri = URI(url)
      return true if uri.scheme == 'unix'

      LOCAL_HOSTS.include?(uri.host)
    rescue URI::InvalidURIError
      false
    end

    def local_filesystem_storage?
      options = Paperclip::Attachment.default_options
      return false unless options[:storage].to_s == 'filesystem'

      options[:path] = Rails.root.join('spec/test_files/:class/:id_partition/:style.:extension').to_s
      true
    end

    def raise_refusal(check)
      raise "refusing to run benchmark: #{check} is not a confirmed local test resource"
    end
  end
end
