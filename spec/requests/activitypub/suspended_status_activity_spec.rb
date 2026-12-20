# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'ActivityPub status activity for a suspended author' do
  let(:author) { Fabricate(:account) }
  let!(:status) { Fabricate(:status, account: author) }

  before { author.suspend! }

  it 'returns gone for a permanent suspension' do
    author.deletion_request.destroy!
    get activity_account_status_path(author, status), headers: { 'Accept' => 'application/activity+json' }

    expect(response).to have_http_status(:gone)
  end

  it 'returns forbidden for a temporary suspension' do
    get activity_account_status_path(author, status), headers: { 'Accept' => 'application/activity+json' }

    expect(response).to have_http_status(:forbidden)
  end
end
