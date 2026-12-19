# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'Timeline page link lookups', type: :request do
  let(:user) { Fabricate(:user) }
  let(:list) { Fabricate(:list, account: user.account) }
  let(:tag) { Fabricate(:tag, name: 'pagelinks') }
  let(:token) { Fabricate(:accessible_access_token, resource_owner_id: user.id, scopes: 'read') }

  before do
    4.times do |i|
      author = Fabricate(:account, domain: "server#{i}.example", note: %(<a href="https://note.example/#{i}">note</a>))
      post = Fabricate(:status, account: author, text: %(<p><a href="https://short.example/#{i}">url</a></p>), tags: [tag])
      redis.zadd(FeedManager.instance.key(:home, user.account_id), post.id, post.id)
      redis.zadd(FeedManager.instance.key(:list, list.id), post.id, post.id)
    end
    RedirectLink.create!(url: 'https://short.example/1', redirected_url: 'https://target.example/page')
  end

  def fetch_page(path, compact, headers)
    get "/api/v1/timelines/#{path}", params: { limit: 4, compact: compact }, headers: headers
    expect(response).to have_http_status(:ok)
    expect((compact ? body_as_json[:statuses] : body_as_json).size).to eq(4)
    [response.body, response.headers['Link'].to_s]
  end

  %i(home list tag anonymous_tag).each do |timeline|
    [false, true].each do |compact|
      it "batches links without changing #{timeline} JSON or pagination (compact=#{compact})" do
        path = { home: 'home', list: "list/#{list.id}", tag: "tag/#{tag.name}", anonymous_tag: "tag/#{tag.name}" }.fetch(timeline)
        headers = timeline == :anonymous_tag ? {} : { 'Authorization' => "Bearer #{token.token}" }
        batch = false
        allow(TimelineLinkLookups).to receive(:for_page).and_wrap_original do |original, *args, **options, &block|
          batch ? original.call(*args, **options, &block) : block.call
        end

        expected = fetch_page(path, compact, headers)
        batch = true
        names = []
        listener = lambda do |*args|
          names << args.last[:name] unless args.last[:cached]
        end
        ActiveSupport::Notifications.subscribed(listener, 'sql.active_record') do
          expect(fetch_page(path, compact, headers)).to eq(expected)
        end

        expect(names.count('RedirectLink Load')).to eq(1)
        expect(TimelineLinkLookups.profiles).to be_nil
      end
    end
  end
end
