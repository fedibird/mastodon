# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'API V1 Notifications' do
  let(:user)    { Fabricate(:user, account: Fabricate(:account, username: 'alice')) }
  let(:scopes)  { 'read:notifications' }
  let(:token)   { Fabricate(:accessible_access_token, resource_owner_id: user.id, scopes: scopes) }
  let(:headers) { { 'Authorization' => "Bearer #{token.token}", 'Accept' => 'application/json' } }
  let(:params)  { {} }

  describe 'GET /api/v1/notifications/unread_count' do
    subject do
      get '/api/v1/notifications/unread_count', headers: headers, params: params
    end

    context 'with notifications' do
      let(:follower) { Fabricate(:account) }

      before do
        first_status = PostStatusService.new.call(user.account, text: 'Test')
        ReblogService.new.call(Fabricate(:user).account, first_status)
        PostStatusService.new.call(Fabricate(:account), text: 'Hello @alice')
        FavouriteService.new.call(Fabricate(:account), first_status)
        FavouriteService.new.call(Fabricate(:account), first_status)
        FollowService.new.call(follower, user.account)
      end

      it 'returns the unread count', :aggregate_failures do
        subject

        expect(response).to have_http_status(200)
        expect(response.content_type).to start_with('application/json')
        expect(body_as_json.keys).to eq %i(count)
        expect(body_as_json[:count]).to eq 5
      end

      context 'with a read marker' do
        let!(:marker) do
          notifications = user.account.notifications.browserable.order(id: :asc).to_a
          user.markers.create!(timeline: 'notifications', last_read_id: notifications[2].id)
        end

        it 'counts only notifications newer than the marker and leaves the marker unchanged', :aggregate_failures do
          expect { subject }.not_to(change { marker.reload.attributes.slice('last_read_id', 'updated_at', 'lock_version') })

          expect(response).to have_http_status(200)
          expect(body_as_json).to eq(count: 2)
        end
      end

      context 'with exclude_types' do
        let(:params) { { exclude_types: %w(mention) } }

        it 'omits the excluded type' do
          subject

          expect(response).to have_http_status(200)
          expect(body_as_json[:count]).to eq 4
        end
      end

      context 'with types' do
        let(:params) { { types: %w(mention) } }

        it 'counts only the requested type' do
          subject

          expect(response).to have_http_status(200)
          expect(body_as_json[:count]).to eq 1
        end
      end

      context 'with account_id' do
        let(:params) { { account_id: follower.id } }

        it 'counts only notifications from that account' do
          subject

          expect(response).to have_http_status(200)
          expect(body_as_json[:count]).to eq 1
        end
      end

      context 'with limit=2' do
        let(:params) { { limit: 2 } }

        it 'caps the count at the requested limit' do
          subject

          expect(response).to have_http_status(200)
          expect(body_as_json[:count]).to eq 2
        end
      end

      context 'with a negative limit' do
        let(:params) { { limit: -2 } }

        it 'uses the absolute value' do
          subject

          expect(response).to have_http_status(200)
          expect(body_as_json[:count]).to eq 2
        end
      end

      context 'when unread notifications exceed the default cap' do
        before do
          stub_const('Api::V1::NotificationsController::DEFAULT_NOTIFICATIONS_COUNT_LIMIT', 2)
        end

        it 'caps the count at the default limit' do
          subject

          expect(response).to have_http_status(200)
          expect(body_as_json[:count]).to eq 2
        end
      end

      context 'when the requested limit exceeds the maximum' do
        before do
          stub_const('Api::V1::NotificationsController::MAX_NOTIFICATIONS_COUNT_LIMIT', 2)
        end

        let(:params) { { limit: 9999 } }

        it 'caps the count at the maximum' do
          subject

          expect(response).to have_http_status(200)
          expect(body_as_json[:count]).to eq 2
        end
      end
    end

    context 'with the read scope' do
      let(:scopes) { 'read' }

      it 'returns http success' do
        subject

        expect(response).to have_http_status(200)
        expect(body_as_json[:count]).to eq 0
      end
    end

    context 'with a write:notifications token' do
      let(:scopes) { 'write:notifications' }

      it 'returns http forbidden' do
        subject

        expect(response).to have_http_status(403)
        expect(response.content_type).to start_with('application/json')
      end
    end

    context 'with a write-only token' do
      let(:scopes) { 'write' }

      it 'returns http forbidden' do
        subject

        expect(response).to have_http_status(403)
      end
    end

    context 'with the profile scope' do
      let(:scopes) { 'profile' }

      it 'returns http forbidden' do
        subject

        expect(response).to have_http_status(403)
      end
    end

    context 'without a token' do
      let(:headers) { { 'Accept' => 'application/json' } }

      it 'returns http unauthorized' do
        subject

        expect(response).to have_http_status(401)
        expect(response.content_type).to start_with('application/json')
      end
    end

    context 'with an application-only token' do
      let(:token) { Fabricate(:accessible_access_token, resource_owner_id: nil, scopes: 'read:notifications') }

      it 'rejects the request' do
        subject

        expect(response).to have_http_status(422)
        expect(response.content_type).to start_with('application/json')
        expect(body_as_json[:error]).to eq 'This method requires an authenticated user'
      end
    end
  end

  describe 'GET /api/v1/notifications' do
    def notification_page(options = {})
      get '/api/v1/notifications', headers: headers, params: options
      expect(response).to have_http_status(:ok)
      [response.parsed_body, response.headers['Link'].to_s]
    end

    it 'preserves mixed pages, shared targets and cursors without per-status suffix queries' do
      author = Fabricate(:user).account
      statuses = Array.new(4) { |i| PostStatusService.new.call(user.account, text: "Favourite #{i}") }
      statuses.each { |status| FavouriteService.new.call(author, status) }
      FavouriteService.new.call(Fabricate(:account), statuses.first)
      FollowService.new.call(author, user.account)
      PostStatusService.new.call(author, text: 'Hello @alice', visibility: :direct)

      optimized = false
      allow(TimelineLinkLookups).to receive(:for_page).and_wrap_original do |original, records, **options, &block|
        optimized ? original.call(records, **options, &block) : block.call
      end

      counts = /SELECT COUNT\(\*\) FROM "media_attachments"/i
      references = /SELECT 1 AS one .*\b(?:FROM|JOIN) "status_references"/i
      queries = []
      listener = ->(*args) { queries << args.last[:sql] }
      expected = ActiveSupport::Notifications.subscribed(listener, 'sql.active_record') { notification_page }
      expect(queries.grep(counts).size).to be >= statuses.size
      expect(queries.grep(references).size).to be >= statuses.size
      expect(expected.first.pluck('type')).to contain_exactly('follow', 'mention', *Array.new(5, 'favourite'))
      cursor = { max_id: expected.first.second.fetch('id'), limit: 2 }
      following_page = notification_page(cursor)

      optimized = true
      queries.clear
      ActiveSupport::Notifications.subscribed(listener, 'sql.active_record') do
        expect(notification_page).to eq(expected)
      end

      expect(queries.grep(counts)).to be_empty
      expect(queries.grep(references)).to be_empty
      expect(notification_page(cursor)).to eq(following_page)
      expect(TimelineLinkLookups.parsed_links).to be_nil
    end

    it 'skips page lookups for empty and follow-only responses' do
      FollowService.new.call(Fabricate(:account), user.account)
      expect(TimelineLinkLookups).not_to receive(:for_page)

      page, = notification_page
      expect(page.pluck('type')).to eq(['follow'])
      expect(notification_page(since_id: page.first.fetch('id')).first).to be_empty
    end

    it 'keeps the one-argument limit cap' do
      stub_const('Api::V1::NotificationsController::DEFAULT_NOTIFICATIONS_LIMIT', 1)
      status = PostStatusService.new.call(user.account, text: 'Test')
      3.times { FavouriteService.new.call(Fabricate(:account), status) }

      get '/api/v1/notifications', headers: headers, params: { limit: 100 }

      expect(response).to have_http_status(200)
      expect(body_as_json.size).to eq 2
    end
  end
end
