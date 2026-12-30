# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Api::V1::MarkersController, type: :controller do
  render_views

  let!(:user)  { Fabricate(:user, account: Fabricate(:account, username: 'alice')) }
  let!(:token) { Fabricate(:accessible_access_token, resource_owner_id: user.id, scopes: 'read:statuses write:statuses') }

  before { allow(controller).to receive(:doorkeeper_token) { token } }

  describe 'online counts' do
    before do
      allow(OnlineActivity).to receive(:enabled?).and_return(true)
      allow(OnlineActivity).to receive(:record)
    end

    it 'counts one authenticated request and one advance across two timelines' do
      post :create, params: { home: { last_read_id: '123' }, notifications: { last_read_id: '456' } }

      expect(OnlineActivity).to have_received(:record).with('api', user.account_id).once
      expect(OnlineActivity).to have_received(:record).with('reading', user.account_id).once
      expect(OnlineActivity).to_not have_received(:record).with('interaction', anything)
    end

    it 'excludes repeated or decreasing positions and GETs' do
      Fabricate(:marker, timeline: 'home', last_read_id: 123, user: user)
      post :create, params: { home: { last_read_id: '123' } }
      post :create, params: { home: { last_read_id: '122' } }
      get :index, params: { timeline: %w(home) }

      expect(OnlineActivity).to have_received(:record).with('api', user.account_id).exactly(3).times
      expect(OnlineActivity).to_not have_received(:record).with('reading', anything)
    end

    it 'skips requests without a user token' do
      allow(controller).to receive(:doorkeeper_token).and_return(nil)
      get :index, params: { timeline: %w(home) }

      expect(response).to have_http_status(401)
      expect(OnlineActivity).to_not have_received(:record)
    end

    it 'skips failed requests' do
      allow(Marker).to receive(:transaction).and_raise(ActiveRecord::StaleObjectError)
      post :create, params: { home: { last_read_id: '123' } }

      expect(response).to have_http_status(409)
      expect(OnlineActivity).to_not have_received(:record)
    end

    it 'does not alter the response if the recorder fails' do
      allow(OnlineActivity).to receive(:record).and_raise(IOError)
      post :create, params: { home: { last_read_id: '123' } }

      expect(response).to have_http_status(200)
      expect(user.markers.first.last_read_id).to eq 123
    end
  end
end

RSpec.describe Api::V1::Statuses::FavouritesController, type: :controller do
  render_views

  let(:user)  { Fabricate(:user, account: Fabricate(:account, username: 'alice')) }
  let(:app)   { Fabricate(:application, name: 'Test app', website: 'http://testapp.com') }
  let(:token) { Fabricate(:accessible_access_token, resource_owner_id: user.id, scopes: 'write:favourites', application: app) }

  context 'with an oauth token' do
    before do
      allow(controller).to receive(:doorkeeper_token) { token }
    end

    it 'records successful favourite requests but not withdrawals as interactions' do
      allow(OnlineActivity).to receive(:enabled?).and_return(true)
      allow(OnlineActivity).to receive(:record)
      target = Fabricate(:status, account: user.account)

      post :create, params: { status_id: target.id }
      post :destroy, params: { status_id: target.id }

      expect(OnlineActivity).to have_received(:record).with('interaction', user.account_id).once
      expect(OnlineActivity).to have_received(:record).with('api', user.account_id).twice
    end
  end
end
