# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Api::V2::InstancesController, type: :controller do
  render_views

  before do
    stub_webpacker_manifest
  end

  describe 'GET #show' do
    it 'returns http success' do
      get :show

      expect(response).to have_http_status(200)
    end

    it 'isolates cached responses across revisions and reuses each revision on rollback' do
      allow(REST::InstanceSerializer).to receive(:new).and_call_original

      %w(previous current previous).each do |revision|
        allow(Mastodon::Version).to receive(:source_tag).and_return(revision)

        get :show

        expect(response).to have_http_status(200)
        expect(JSON.parse(response.body)['source_url']).to eq("#{Mastodon::Version.source_base_url}/tree/#{revision}")
      end

      expect(REST::InstanceSerializer).to have_received(:new).twice
    end

    it 'includes the filter_v2 capability' do
      get :show

      expect(JSON.parse(response.body)['fedibird_capabilities']).to include('filter_v2')
    end

    it 'exposes the v2-only Fedibird catalog alongside legacy capabilities' do
      get :show

      body = JSON.parse(response.body)
      expect(body['fedibird_capabilities']).to include('filter_v2')
      expect(body['fedibird_capabilities'].last(2)).to eq %w(emoji_details personal_emoji_sets)
      expect(body['fedibird_capabilities']).not_to include('emoji_mutes', 'emoji_registration_requests')
      expect(body.dig('fedibird', 'rest', 'supported')).to include('status_expiration', 'group_directory', 'emoji_details', 'personal_emoji_sets')
      expect(body.dig('fedibird', 'rest', 'contextual')).not_to have_key('emoji_mutes')
      expect(body.dig('fedibird', 'activitypub', 'supported')).to include('group_actor')
    end

    it 'advertises Mastodon 4.2.13 without api_versions' do
      get :show

      body = JSON.parse(response.body)

      expect(body['version']).to eq '4.2.13'
      expect(body).not_to have_key('api_versions')
      expect(body['fedibird_capabilities']).to include('filter_v2')
    end

    it 'returns the configured status page URL' do
      previous = Setting.status_page_url
      Setting.status_page_url = 'https://status.example.com'

      get :show

      expect(JSON.parse(response.body).dig('configuration', 'urls', 'status')).to eq 'https://status.example.com'
    ensure
      Setting.status_page_url = previous
    end
  end

  def stub_webpacker_manifest
    manifest = Webpacker.instance.manifest
    resolver = ->(name, **opts) { opts[:with_integrity] ? ["/packs-test/#{name}", nil] : "/packs-test/#{name}" }
    allow(manifest).to receive(:lookup!, &resolver)
    allow(manifest).to receive(:lookup, &resolver)
  end
end
