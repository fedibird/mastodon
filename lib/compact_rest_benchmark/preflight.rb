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
      name.match?(/\A[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*_test\d*\z/) && (host.empty? || LOCAL_HOSTS.include?(host))
    end

    def local_test_redis?
      RedisConfiguration.with { |client| isolated_redis_client?(client) }
    rescue StandardError
      false
    end

    def isolated_redis_client?(client)
      namespace = redis_namespace(client)
      return false if namespace.nil? || !namespace.start_with?('mastodon_test')

      raw = client.respond_to?(:redis) ? client.redis : client
      location = raw.respond_to?(:_client) ? raw._client : nil
      return false if location.nil?

      local_redis_location?(location)
    end

    def redis_namespace(client)
      return nil unless client.respond_to?(:namespace)

      value = client.namespace
      return nil if value.nil? || value.to_s.empty?

      value.to_s
    end

    def local_redis_location?(location)
      path = location.respond_to?(:path) ? location.path.to_s : ''
      host = location.respond_to?(:host) ? location.host.to_s : ''
      return local_socket?(path) if path.present?

      LOCAL_HOSTS.include?(host)
    end

    def local_socket?(path)
      path.start_with?('/') && (File.socket?(path) || File.exist?(path))
    end

    def local_filesystem_storage?
      options = Paperclip::Attachment.default_options
      options[:storage].to_s == 'filesystem'
    end

    def raise_refusal(check)
      raise "refusing to run benchmark: #{check} is not a confirmed local test resource"
    end
  end
end
