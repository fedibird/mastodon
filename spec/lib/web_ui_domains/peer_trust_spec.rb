# frozen_string_literal: true

require 'rails_helper'

RSpec.describe WebUiDomains::PeerTrust do
  it 'does not trust a false result from the Rack peer filter' do
    allow(Rails.configuration.action_dispatch).to receive(:trusted_proxies).and_return(nil)
    allow(Rack::Request).to receive(:ip_filter).and_return(->(ip) { ip == '127.0.0.1' })
    expect(described_class.trusted?('198.51.100.2', :application)).to be(false)
    expect(described_class.trusted?('127.0.0.1', :application)).to be(true)
  end
end
