# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'Persisted enum values' do
  it 'keeps Fedibird visibility codes distinct from searchability' do
    status = Status.new(visibility: :external, searchability: :personal)

    expect(status).to be_external_visibility
    expect(status).to be_personal_searchability
    expect(status.attributes_for_database.values_at('visibility', 'searchability')).to eq([201, 200])
    expect(Status.visibilities.fetch('mutual')).to eq(100)
    expect(Status.searchabilities).not_to have_key('external')
  end

  it 'keeps the array order and prefixed account predicates' do
    account = Account.new(protocol: :activitypub, suspension_origin: :remote)

    expect(account).to be_activitypub
    expect(account).to be_suspension_origin_remote
    expect(account.attributes_for_database.values_at('protocol', 'suspension_origin')).to eq([1, 1])
  end

  it 'keeps string-backed authentication methods' do
    login = LoginActivity.new(authentication_method: :otp)

    expect(login).to be_otp
    expect(login.attributes_for_database.fetch('authentication_method')).to eq('otp')
  end
end
