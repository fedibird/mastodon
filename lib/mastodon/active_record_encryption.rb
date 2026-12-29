# frozen_string_literal: true

module Mastodon
  module ActiveRecordEncryption
    VARIABLES = {
      primary_key: 'ACTIVE_RECORD_ENCRYPTION_PRIMARY_KEY',
      deterministic_key: 'ACTIVE_RECORD_ENCRYPTION_DETERMINISTIC_KEY',
      key_derivation_salt: 'ACTIVE_RECORD_ENCRYPTION_KEY_DERIVATION_SALT',
    }.freeze

    def self.configure(options, env = ENV)
      values = VARIABLES.transform_values { |name| env[name].presence }
      return if values.values.all?(&:nil?)

      missing = VARIABLES.select { |key, _| values[key].nil? }.values
      raise ArgumentError, "Missing Active Record Encryption settings: #{missing.join(', ')}" if missing.any?

      options.merge!(values)
    end
  end
end
