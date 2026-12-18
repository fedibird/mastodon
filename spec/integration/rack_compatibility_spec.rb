# frozen_string_literal: true

require 'rails_helper'
require 'rack/lint'
require 'rack/mock'
require 'rackup'

RSpec.describe 'Rack compatibility' do
  it 'keeps the edge host, scheme and client address when Forwarded also arrives' do
    request = Rack::Request.new(Rack::MockRequest.env_for(
      'http://server.example/',
      'HTTP_FORWARDED' => 'for=192.0.2.9;host=other.example;proto=http',
      'HTTP_X_FORWARDED_PROTO' => 'https',
      'HTTP_X_FORWARDED_FOR' => '192.0.2.1',
      'REMOTE_ADDR' => '127.0.0.1'
    ))

    expect(request.host).to eq('server.example')
    expect(request.scheme).to eq('https')
    expect(request.ip).to eq('192.0.2.1')
  end

  it 'loads the Puma handler through rackup' do
    expect(Rackup::Handler.get(:puma).name).to eq('Rackup::Handler::Puma')
  end

  {
    '/users/alice' => '/@alice',
    '/users/alice/following' => '/@alice/following',
    '/users/alice/followers' => '/@alice/followers',
    '/users/alice/statuses/123' => '/@alice/123',
  }.each do |source, destination|
    it "redirects HTML requests for #{source} and varies by Origin and Accept" do
      response = Rack::MockRequest.new(Rails.application).get(source, 'HTTP_ACCEPT' => 'text/html')

      expect(response.status).to eq(301)
      expect(URI.parse(response['location']).path).to eq(destination)
      expect(response['vary'].downcase.split(',').map(&:strip)).to include('origin', 'accept')
    end
  end

  it 'serves WebP with its image type' do
    expect(Rack::Mime.mime_type('.webp')).to eq('image/webp')
  end

  it 'accepts API preflight requests without enabling cross-origin credentials' do
    client = Rack::MockRequest.new(Rails.application)
    headers = {
      'HTTP_ORIGIN' => 'https://client.example',
      'HTTP_ACCESS_CONTROL_REQUEST_METHOD' => 'POST',
      'HTTP_ACCESS_CONTROL_REQUEST_HEADERS' => 'authorization,content-type',
    }

    api = client.options('/api/v1/statuses', headers)
    expect(api.status).to eq(200)
    expect(api['access-control-allow-origin']).to eq('*')
    expect(api['access-control-allow-methods']).to include('POST')
    expect(api['access-control-allow-credentials']).to be_nil
    expect(client.options('/settings/profile', headers)['access-control-allow-origin']).to be_nil
  end

  it 'returns a Rack-compliant JSON response when throttled' do
    app = lambda do |env|
      env['rack.attack.match_data'] = { limit: 100, period: 60 }
      Rack::Attack.throttled_responder.call(Rack::Attack::Request.new(env))
    end

    result = Rack::MockRequest.new(Rack::Lint.new(app)).get('/api/v1/statuses')
    expect(result.status).to eq(429)
    expect(result['content-type']).to eq('application/json')
    expect(result['x-ratelimit-limit']).to eq('100')
    expect(result['x-ratelimit-remaining']).to eq('0')
    expect(Time.iso8601(result['x-ratelimit-reset'])).to be_utc
    expect(JSON.parse(result.body).fetch('error')).to be_present
  end
end
