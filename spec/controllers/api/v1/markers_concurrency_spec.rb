# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Api::V1::MarkersController, type: :controller do
  render_views

  let!(:user)  { Fabricate(:user, account: Fabricate(:account, username: 'alice')) }
  let!(:token) { Fabricate(:accessible_access_token, resource_owner_id: user.id, scopes: 'read:statuses write:statuses') }

  before { allow(controller).to receive(:doorkeeper_token) { token } }

  describe 'POST #create' do
    context 'when another request creates the marker after the lookup' do
      let(:timeline) { 'home' }
      let!(:winner) { Fabricate(:marker, user: user, timeline: timeline, last_read_id: 69_420) }

      before do
        # Simulate the stale lookup, then exercise the real unique index and rollback.
        allow(controller).to receive(:current_user).and_return(user)
        allow(user.markers).to receive(:find_or_initialize_by).and_call_original
        allow(user.markers).to receive(:find_or_initialize_by).with(timeline: timeline).and_return(user.markers.build(timeline: timeline))
      end

      it 'returns the persisted marker for an identical write' do
        post :create, params: { home: { last_read_id: '69420' } }

        expect(response).to have_http_status(200)
        expect(body_as_json[:home]).to include(last_read_id: '69420', version: winner.lock_version)
        expect(user.markers.reload.to_a).to eq [winner]
      end

      it 'returns conflict without overwriting a different position' do
        post :create, params: { home: { last_read_id: '69000' } }

        expect(response).to have_http_status(409)
        expect(winner.reload.last_read_id).to eq 69_420
      end

      context 'when the second timeline conflicts' do
        let(:timeline) { 'notifications' }

        it 'rolls back the earlier home update and does not acknowledge it' do
          home = Fabricate(:marker, user: user, timeline: 'home', last_read_id: 10)
          allow(user.markers).to receive(:find_or_initialize_by).with(timeline: 'home').and_return(home)
          allow(home).to receive(:update!).and_call_original

          post :create, params: { home: { last_read_id: '20' }, notifications: { last_read_id: '69420' } }

          expect(home).to have_received(:update!)
          expect(response).to have_http_status(409)
          expect(home.reload.last_read_id).to eq 10
        end
      end
    end

    it 'preserves the conflict response for stale updates' do
      allow(Marker).to receive(:transaction).and_raise(ActiveRecord::StaleObjectError)

      post :create, params: { home: { last_read_id: '69420' } }

      expect(response).to have_http_status(409)
    end

    it 'does not turn unrelated uniqueness errors into success' do
      allow(Marker).to receive(:transaction).and_raise(ActiveRecord::RecordNotUnique)

      post :create, params: { home: { last_read_id: '69420' } }

      expect(response).to have_http_status(422)
    end
  end
end
