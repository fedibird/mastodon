# frozen_string_literal: true

require 'rails_helper'
require_relative '../../config/smtp_starttls'

RSpec.describe SmtpStarttls do
  %w[SMTP_ENABLE_STARTTLS_AUTO SECOND_SMTP_ENABLE_STARTTLS_AUTO].each do |key|
    context "with #{key}" do
      it 'keeps automatic STARTTLS on by default' do
        expect(described_class.enabled?(key, {})).to be(true)
        expect(described_class.enabled?(key, key => '')).to be(true)
      end

      it 'passes booleans to Mail, preserving explicit false' do
        expect(described_class.enabled?(key, key => 'true')).to be(true)
        expect(described_class.enabled?(key, key => 'false')).to be(false)
        expect(described_class.enabled?(key, key => '1')).to be(true)
        expect(described_class.enabled?(key, key => '0')).to be(false)
      end

      it 'rejects invalid values without silently disabling encryption' do
        expect { described_class.enabled?(key, key => 'typo') }.to raise_error(ArgumentError, /#{key}/)
      end
    end
  end
end
