# frozen_string_literal: true

require 'rails_helper'

RSpec.describe WebUiDomains::Ceremony do
  let(:origin) { 'https://one.web.example.org' }
  let(:scope) { SecureRandom.hex(8) }
  let(:store) { {} }

  def ceremony(session = store, purpose: :login, host: origin)
    described_class.new(host, purpose, 123, scope, session)
  end

  it 'atomically replaces a generation and rejects cookie replay across scopes' do
    ceremony.issue('first')
    stale = store.dup
    ceremony.issue('replacement')
    replay = store.dup
    expect(ceremony(stale).consume).to be_nil
    expect(ceremony(store.dup, host: 'https://two.web.example.org').consume).to be_nil
    expect(ceremony(store.dup, purpose: :registration).consume).to be_nil
    expect(ceremony.consume).to eq 'replacement'
    expect(ceremony(replay).consume).to be_nil
  end

  it 'does not fall back to a string challenge if the server store is unavailable' do
    store[:webauthn_challenge] = 'legacy'
    ceremony.issue('previous')
    strict = ceremony
    allow(strict).to receive(:redis).and_raise(Redis::CannotConnectError)
    expect(strict.issue('new')).to be_nil
    expect(strict.consume).to be_nil
    expect(ceremony(store, host: nil).consume).to eq 'legacy'
  end
end
