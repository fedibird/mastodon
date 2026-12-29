# frozen_string_literal: true

require 'attr_encrypted'

module LegacyOtpStorage
  extend ActiveSupport::Concern

  included do
    # Devise reads legacy_otp_secret when its encrypted attribute is empty.
    # Keep the dirty tracking of attr_encrypted off that virtual Rails attribute
    # until every process can read the new format and has encryption keys.
    attr_encrypted :legacy_otp_secret, attribute: :encrypted_otp_secret,
                                       key: Rails.configuration.x.otp_secret,
                                       mode: :per_attribute_iv_and_salt
    alias_method :otp_secret=, :legacy_otp_secret=
  end

  private

  def attribute_names_for_serialization
    super - %w(otp_secret legacy_otp_secret encrypted_otp_secret encrypted_otp_secret_iv encrypted_otp_secret_salt otp_backup_codes)
  end
end
