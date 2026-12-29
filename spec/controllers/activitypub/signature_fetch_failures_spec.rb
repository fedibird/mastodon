# frozen_string_literal: true

require 'rails_helper'

RSpec.shared_examples 'unavailable remote signing key' do
  let(:parent_status) { Fabricate(:status, visibility: :private) }
  let(:fetch) { instance_double(ActivityPub::FetchRemoteKeyService) }

  before do
    allow(controller).to receive(:authorized_fetch_mode?).and_return(true)
    allow(ActivityPub::FetchRemoteKeyService).to receive(:new).and_return(fetch)
    request.headers['Date'] = Time.now.utc.httpdate
    request.headers['Signature'] = 'keyId="https://remote.example/actor#main-key",algorithm="rsa-sha256",headers="date host (request-target)",signature="Zm9v"'
  end

  it 'rejects the signature without contacting an open circuit' do
    expect(fetch).not_to receive(:call)
    allow(controller).to receive(:stoplight_wrap_request).and_raise(Stoplight::Error::RedLight)

    fetch_json

    expect(response).to have_http_status(:unauthorized)
    expect(response.body).to include('Fetching attempt skipped')
  end

  it 'keeps private posts hidden when signatures are optional' do
    allow(controller).to receive(:authorized_fetch_mode?).and_return(false)
    allow(controller).to receive(:stoplight_wrap_request).and_raise(Stoplight::Error::RedLight)

    fetch_json

    expect(response).to have_http_status(:not_found)
  end

  it 'rejects an unexpected response from the key server' do
    expect(fetch).to receive(:call).and_raise(Mastodon::UnexpectedResponseError)

    fetch_json

    expect(response).to have_http_status(:unauthorized)
    expect(response.body).to include('unexpected reply')
  end
end

RSpec.describe ActivityPub::RepliesController, type: :controller do
  def fetch_json
    get :index, params: { account_username: parent_status.account.username, status_id: parent_status.id }, format: :json
  end

  include_examples 'unavailable remote signing key'
end

RSpec.describe ActivityPub::StatusesController, type: :controller do
  def fetch_json
    get :show, params: { account_username: parent_status.account.username, id: parent_status.id }, format: :json
  end

  include_examples 'unavailable remote signing key'
end
