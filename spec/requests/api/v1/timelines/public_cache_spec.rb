# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'Anonymous public timeline cache' do
  let(:path) { '/api/v1/timelines/public?limit=40' }

  around do |example|
    original = ENV['PUBLIC_TIMELINE_MICROCACHE']
    ENV['PUBLIC_TIMELINE_MICROCACHE'] = 'true'
    example.run
  ensure
    ENV['PUBLIC_TIMELINE_MICROCACHE'] = original
  end

  it 'keeps the public feed and pagination without setting a session cookie' do
    visible = Fabricate(:status, visibility: :public)
    Fabricate(:status, visibility: :private)
    get path, headers: { 'Accept-Language' => 'ja' }
    expect(response).to have_http_status(:ok)
    expect(body_as_json.pluck(:id)).to eq([visible.id.to_s])
    expect(response.headers['Link'].to_s).to include('min_id')
    expect(response.headers['Set-Cookie']).to be_nil
    expect(response.headers['Cache-Control']).to include('max-age=4', 'public', 'must-revalidate')
    expect(response.headers['Cache-Control']).not_to include('stale')
    expect(response.headers['Vary']).to include('Authorization', 'Cookie', 'Accept-Language')
  end

  it 'keeps authenticated responses out of shared storage' do
    token = Fabricate(:accessible_access_token, resource_owner_id: Fabricate(:user).id, scopes: 'read:statuses')
    get path, headers: { 'Authorization' => "Bearer #{token.token}" }
    expect(response).to have_http_status(:ok)
    expect(response.headers['Cache-Control']).to include('no-store')
  end

  it 'excludes pages containing scheduled expirations' do
    status = Fabricate(:status)
    Fabricate(:status_expire, status_id: status.id, expires_at: 1.hour.from_now)
    get path
    expect(response).to have_http_status(:ok)
    expect(response.headers['Cache-Control']).to include('no-store')
  end

  it 'does not silently turn on the shared cache when the flag is unset' do
    ENV.delete('PUBLIC_TIMELINE_MICROCACHE')
    get path
    expect(response.headers['Cache-Control']).to include('max-age=15')
  end

  it 'excludes requests carrying a cookie' do
    cookies[:locale] = 'ja'
    get path
    expect(response.headers['Cache-Control']).to include('no-store')
  end

  it 'excludes other query parameters and signed requests' do
    get "#{path}&compact=true"
    expect(response.headers['Cache-Control']).to include('no-store')
    get path, headers: { 'Signature' => 'present' }
    expect(response.headers['Cache-Control']).to include('no-store')
  end
end
