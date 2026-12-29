# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Mastodon::ActiveRecordEncryption do
  let(:options) { ActiveSupport::OrderedOptions.new }
  let(:settings) do
    {
      'ACTIVE_RECORD_ENCRYPTION_PRIMARY_KEY' => 'primary',
      'ACTIVE_RECORD_ENCRYPTION_DETERMINISTIC_KEY' => 'deterministic',
      'ACTIVE_RECORD_ENCRYPTION_KEY_DERIVATION_SALT' => 'salt',
    }
  end

  it 'preserves Rails defaults with absent or blank variables' do
    options.primary_key = 'existing'
    described_class.configure(options, {})
    described_class.configure(options, settings.transform_values { ' ' })
    expect(options.to_h).to eq(primary_key: 'existing')
  end

  it 'rejects partial settings without leaking values or applying a subset' do
    settings.each_key do |name|
      expect { described_class.configure(options, settings.merge(name => '')) }
        .to raise_error(ArgumentError, "Missing Active Record Encryption settings: #{name}")
      expect(options).to be_empty
    end
  end

  it 'maps all three settings to Rails without changing unrelated options' do
    options.support_unencrypted_data = false
    described_class.configure(options, settings)
    expect(options.to_h).to eq(primary_key: 'primary', deterministic_key: 'deterministic', key_derivation_salt: 'salt', support_unencrypted_data: false)
  end

  if ENV['CI_CHECK_AR_ENCRYPTION'] == '1'
    it 'uses the temporary settings for a real encryption round trip' do
      encryption = ActiveRecord::Encryption
      described_class::VARIABLES.each do |key, name|
        expect(encryption.config.public_send(key) == ENV.fetch(name)).to be(true)
      end
      ciphertext = encryption.encryptor.encrypt('temporary probe')
      expect(ciphertext).not_to include('temporary probe')
      expect(encryption.encryptor.decrypt(ciphertext)).to eq 'temporary probe'
    end
  end
end
