# frozen_string_literal: true

require 'rails_helper'

RSpec.describe User, type: :model do
  describe 'otp_secret' do
    it 'is encrypted with OTP_SECRET environment variable' do
      user = Fabricate(:user,
                       encrypted_otp_secret: "Fttsy7QAa0edaDfdfSz094rRLAxc8cJweDQ4BsWH/zozcdVA8o9GLqcKhn2b\nGi/V\n",
                       encrypted_otp_secret_iv: 'rys3THICkr60BoWC',
                       encrypted_otp_secret_salt: '_LMkAGvdg7a+sDIKjI3mR2Q==')

      expect(user.otp_secret).to eq 'anotpsecretthatshouldbeencrypted'
    end
  end

  it 'keeps legacy writes out of the future encrypted column during rollout' do
    user = Fabricate(:user)
    connection = described_class.connection
    connection.execute(<<~SQL.squish)
      CREATE TEMPORARY TABLE legacy_otp_users ON COMMIT DROP AS
      SELECT users.*, NULL::text AS otp_secret FROM users WHERE id = #{connection.quote(user.id)}
    SQL

    legacy_user = stub_const('LegacyOtpUser', Class.new(described_class))
    legacy_user.table_name = 'legacy_otp_users'
    legacy_user.primary_key = 'id'

    record = legacy_user.find(user.id)
    secret = described_class.generate_otp_secret
    record.update!(otp_secret: secret)

    expect(connection.select_value('SELECT otp_secret IS NULL FROM legacy_otp_users')).to be(true)
    expect(record.reload.encrypted_otp_secret).to be_present
    expect(record.otp_secret).to eq(secret)
  end

  it 'rotates the secret for legacy readers and revokes it on disable' do
    reader = stub_const('LegacyOtpReader', Class.new(ApplicationRecord) do
      self.table_name = 'users'
      self.ignored_columns += %w(otp_secret)

      attr_encrypted :otp_secret, key: Rails.configuration.x.otp_secret, mode: :per_attribute_iv_and_salt
    end)

    user = Fabricate(:user, otp_secret: described_class.generate_otp_secret, otp_required_for_login: true)
    original = user.otp_secret
    expect(reader.find(user.id).otp_secret).to eq(original)

    replacement = described_class.generate_otp_secret
    user.update!(otp_secret: replacement)
    expect(user.reload.otp_secret).to eq(replacement)
    expect(reader.find(user.id).otp_secret).to eq(replacement)

    user.disable_two_factor!
    expect(reader.find(user.id).otp_secret).to be_nil
  end

  it 'excludes OTP material from default serialization before and after reload' do
    user = Fabricate(:user, otp_secret: described_class.generate_otp_secret)
    user.generate_otp_backup_codes!
    user.save!

    expect(user.serializable_hash.keys.grep(/otp_secret|otp_backup_codes/)).to be_empty
    expect(user.reload.serializable_hash.keys.grep(/otp_secret|otp_backup_codes/)).to be_empty
  end

  it 'persists a new encrypted secret and consumes each OTP only once' do
    freeze_time do
      secret = described_class.generate_otp_secret
      user = Fabricate(:user, otp_secret: secret, otp_required_for_login: true)
      code = user.current_otp

      stored = described_class.find(user.id)
      expect(stored.encrypted_otp_secret).to be_present
      expect(stored.encrypted_otp_secret).not_to eq secret
      expect(stored.otp_secret).to eq secret
      expect(stored.validate_and_consume_otp!(code)).to be true
      expect(stored.reload.validate_and_consume_otp!(code)).to be false
    end
  end

  it 'keeps backup codes single-use across reloads and clears them when disabled' do
    user = Fabricate(:user, otp_secret: described_class.generate_otp_secret, otp_required_for_login: true)
    codes = user.generate_otp_backup_codes!
    expect(codes.size).to eq(10)
    expect(codes).to all(match(/\A[0-9a-f]{16}\z/))
    first, second = codes
    user.save!

    expect(user.reload.otp_backup_codes).not_to include(first)
    expect(user.otp_backup_codes).not_to include(second)
    expect(user.invalidate_otp_backup_code!(first)).to be true
    user.save!
    expect(user.reload.invalidate_otp_backup_code!(first)).to be false

    user.disable_two_factor!
    expect(user.reload.otp_required_for_login?).to be false
    expect(user.encrypted_otp_secret).to be_nil
    expect(user.otp_backup_codes).to be_empty
    expect(user.invalidate_otp_backup_code!(second)).to be false
  end
end
