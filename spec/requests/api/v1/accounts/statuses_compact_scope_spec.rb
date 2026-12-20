# frozen_string_literal: true

require 'rails_helper'

describe 'Account statuses compact scope' do
  let(:owner) { Fabricate(:user, account: Fabricate(:account, username: 'profileowner')) }
  let(:owner_token) { Fabricate(:accessible_access_token, resource_owner_id: owner.id, scopes: 'read:statuses') }
  let(:owner_headers) { { 'Authorization' => "Bearer #{owner_token.token}" } }

  def page(headers, compact:)
    get "/api/v1/accounts/#{owner.account.id}/statuses", params: { limit: 20, compact: compact ? 'true' : nil }.compact, headers: headers
    expect(response).to have_http_status(200)
    JSON.parse(response.body)
  end

  def status_ids(body, compact:)
    rows = compact ? body.fetch('statuses') : body
    rows.map { |row| row.fetch('id') }
  end

  def row_for(body, id, compact:)
    rows = compact ? body.fetch('statuses') : body
    rows.find { |row| row.fetch('id') == id.to_s }
  end

  it 'does not revive an expired quote that is also an owner primary' do
    target = Fabricate(:status, account: owner.account, text: 'expired target', visibility: :public)
    quoter = Fabricate(:status, account: owner.account, text: 'quotes expired', visibility: :public, quote: target)
    target.update_columns(expired_at: 1.hour.ago)

    nested = page(owner_headers, compact: false)
    compact = page(owner_headers, compact: true)

    expect(status_ids(compact, compact: true)).to match_array(status_ids(nested, compact: false))
    expect(status_ids(nested, compact: false)).to include(target.id.to_s, quoter.id.to_s)
    expect(row_for(nested, quoter.id, compact: false)['quote']).to be_nil
    expect(row_for(nested, quoter.id, compact: false)).not_to have_key('quote_id')
    expect(row_for(compact, quoter.id, compact: true)['quote']).to be_nil
    expect(row_for(compact, quoter.id, compact: true)).not_to have_key('quote_id')
    expect(compact.fetch('referenced_statuses').map { |row| row.fetch('id') }).not_to include(target.id.to_s)
  end

  it 'omits an expired or discarded quote that is not on the page' do
    other = Fabricate(:account, username: 'outsideauthor')
    expired = Fabricate(:status, account: other, text: 'expired outside', visibility: :public)
    discarded = Fabricate(:status, account: other, text: 'discarded outside', visibility: :public)
    quotes_expired = Fabricate(:status, account: owner.account, text: 'quotes expired outside', visibility: :public, quote: expired)
    quotes_discarded = Fabricate(:status, account: owner.account, text: 'quotes discarded outside', visibility: :public, quote: discarded)
    expired.update_columns(expired_at: 1.hour.ago)
    discarded.discard

    nested = page(owner_headers, compact: false)
    compact = page(owner_headers, compact: true)

    [quotes_expired, quotes_discarded].each do |status|
      expect(row_for(nested, status.id, compact: false)['quote']).to be_nil
      expect(row_for(nested, status.id, compact: false)).not_to have_key('quote_id')
      expect(row_for(compact, status.id, compact: true)['quote']).to be_nil
      expect(row_for(compact, status.id, compact: true)).not_to have_key('quote_id')
    end
    referenced = compact.fetch('referenced_statuses').map { |row| row.fetch('id') }
    expect(referenced).not_to include(expired.id.to_s, discarded.id.to_s)
    expect(status_ids(compact, compact: true)).to match_array(status_ids(nested, compact: false))
  end

  it 'shows the same status ids to the owner, a stranger, and an anonymous viewer' do
    Fabricate(:status, account: owner.account, text: 'open', visibility: :public)
    Fabricate(:status, account: owner.account, text: 'secret', visibility: :private)
    stranger = Fabricate(:user)
    stranger_token = Fabricate(:accessible_access_token, resource_owner_id: stranger.id, scopes: 'read:statuses')
    stranger_headers = { 'Authorization' => "Bearer #{stranger_token.token}" }

    [owner_headers, stranger_headers, {}].each do |headers|
      nested_ids = status_ids(page(headers, compact: false), compact: false)
      compact_ids = status_ids(page(headers, compact: true), compact: true)

      expect(compact_ids).to eq(nested_ids)
    end

    owner_ids = status_ids(page(owner_headers, compact: true), compact: true)
    stranger_ids = status_ids(page(stranger_headers, compact: true), compact: true)
    anonymous_ids = status_ids(page({}, compact: true), compact: true)

    expect(owner_ids.size).to eq(2)
    expect(stranger_ids.size).to eq(1)
    expect(anonymous_ids).to eq(stranger_ids)
  end
end
