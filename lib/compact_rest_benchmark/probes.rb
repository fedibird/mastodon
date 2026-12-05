# frozen_string_literal: true

module CompactRestBenchmark
  class Rendering
    def initialize(user)
      @user = user
    end

    def load(page)
      feed = page.endpoint == :list ? ListFeed.new(List.find(page.list_id)) : HomeFeed.new(@user.account)
      records = feed.get(page.limit, page.max_id, nil, nil, [], only_media: page.only_media)
      Status.preload_cacheable_associations(records) if records.present?
      records
    end

    def render(mode, records)
      text = resource(mode, records).to_json
      { 'text' => text, 'json' => JSON.parse(text) }
    end

    private

    def resource(mode, records)
      return compact_resource(records) if mode == :compact

      nested_resource(records)
    end

    def compact_resource(records)
      ActiveModelSerializers::SerializableResource.new(
        CompactStatusesPresenter.new(statuses: records),
        serializer: REST::CompactStatusesSerializer,
        adapter: :attributes,
        scope: @user,
        scope_name: :current_user
      )
    end

    def nested_resource(records)
      ActiveModelSerializers::SerializableResource.new(
        records,
        each_serializer: REST::StatusSerializer,
        adapter: :attributes,
        relationships: StatusRelationshipsPresenter.new(records, @user.account_id),
        account_relationships: AccountRelationshipsPresenter.new(quote_account_ids(records), @user.account_id),
        scope: @user,
        scope_name: :current_user
      )
    end

    def quote_account_ids(records)
      records.select { |status| status.quote_id.present? }.filter_map { |status| status.quote&.account_id }.uniq
    end
  end

  class HttpProbe
    def initialize(token)
      @headers = { 'Authorization' => "Bearer #{token.token}", 'Accept' => 'application/json' }
      @session = ActionDispatch::Integration::Session.new(Rails.application)
      @session.host!('example.com')
    end

    def timeline(page, compact:)
      @session.get(path(page), params: params(page, compact), headers: @headers)
      capture
    end

    def relationships(ids)
      @session.get('/api/v1/accounts/relationships', params: { id: ids }, headers: @headers)
      capture
    end

    def deflater(page, compact:)
      headers = @headers.merge('Accept-Encoding' => 'gzip')
      @session.get(path(page), params: params(page, compact), headers: headers)
      response = @session.response
      {
        'status' => response.status,
        'content_encoding' => response.headers['Content-Encoding'],
        'body_bytes' => response.body.to_s.bytesize,
      }
    end

    private

    def path(page)
      page.endpoint == :list ? "/api/v1/timelines/list/#{page.list_id}" : '/api/v1/timelines/home'
    end

    def params(page, compact)
      query = { limit: page.limit }
      query[:compact] = 'true' if compact
      query[:max_id] = page.max_id if page.max_id
      query[:only_media] = 'true' if page.only_media
      query
    end

    def capture
      response = @session.response
      body = response.body.to_s
      {
        'status' => response.status,
        'body' => body,
        'link_rels' => response.headers['Link'].to_s.scan(/rel="([^"]+)"/).flatten.sort,
        'content_encoding' => response.headers['Content-Encoding'],
      }
    end
  end
end
