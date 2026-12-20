# frozen_string_literal: true

require 'rails_helper'

RSpec.describe ActivityPub::StatusesController do
  let(:author) { Fabricate(:account) }

  def fetch_activity(visibility = :public, mentioned: nil)
    status = Fabricate(:status, account: author, visibility: visibility)
    Fabricate(:mention, account: mentioned, status: status) if mentioned
    get :activity, params: { account_username: author.username, id: status.id }, format: :json
    status
  end

  def expect_activity(status)
    expect(response).to have_http_status(:ok)
    expect(response.media_type).to eq 'application/activity+json'
    expect(body_as_json[:type]).to eq 'Create'
    expect(body_as_json.dig(:object, :id)).to eq ActivityPub::TagManager.instance.uri_for(status)
  end

  it 'returns a public activity to an anonymous viewer' do
    expect_activity(fetch_activity)
  end

  %i(private direct).each do |visibility|
    it "hides a #{visibility} activity from an anonymous viewer" do
      fetch_activity(visibility)
      expect(response).to have_http_status(:not_found)
    end
  end

  shared_examples 'an identified viewer' do
    it 'returns a public activity' do
      expect_activity(fetch_activity)
    end

    it 'returns a private activity to a follower' do
      viewer.follow!(author)
      expect_activity(fetch_activity(:private))
    end

    it 'returns a direct activity to a mentioned viewer' do
      expect_activity(fetch_activity(:direct, mentioned: viewer))
    end

    %i(private direct).each do |visibility|
      it "hides a #{visibility} activity from an unrelated viewer" do
        fetch_activity(visibility)
        expect(response).to have_http_status(:not_found)
      end
    end
  end

  context 'with a signed-in local user' do
    let(:user) { Fabricate(:user) }
    let(:viewer) { user.account }

    before { sign_in user }

    it_behaves_like 'an identified viewer'
  end

  context 'with an authenticated remote account' do
    let(:viewer) { Fabricate(:account, domain: 'remote.example') }

    before { allow(controller).to receive(:signed_request_account).and_return(viewer) }

    it_behaves_like 'an identified viewer'
  end
end
