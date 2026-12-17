# frozen_string_literal: true

require 'rails_helper'
require_relative '../../../lib/vite/development'

describe Vite::Development::Assets do
  let(:build) { Vite::Development::Build.new(@root) }
  let(:app) { ->(_env) { [200, {}, ['Rails']] } }
  let(:client) { Rack::MockRequest.new(described_class.new(app, build)) }
  let(:manifest) { @root.join('.vite/manifest.json') }

  around do |example|
    Dir.mktmpdir do |dir|
      @root = Pathname.new(dir)
      @root.join('.vite').mkdir
      @root.join('assets').mkdir
      example.run
    end
  end

  def publish(file)
    entry = { file: "assets/#{file}", integrity: "sha256-#{Digest::SHA256.base64digest(file)}", name: 'application', isEntry: true }
    @root.join(entry[:file]).write(file)
    temp = manifest.sub_ext('.tmp')
    temp.write(JSON.generate(app: entry))
    temp.rename(manifest)
  end

  it 'passes other paths through without reading a manifest' do
    expect(client.get('/packs/application.js').body).to eq 'Rails'
  end

  it 'uses lowercase response headers for rejected requests and missing builds' do
    assets = described_class.new(app, build)
    path = '/vite/assets/one.js'
    expect(assets.call(Rack::MockRequest.env_for(path, method: 'POST'))).to eq([405, { 'allow' => 'GET, HEAD' }, []])
    expect(assets.call(Rack::MockRequest.env_for(path))).to eq([503, { 'cache-control' => 'no-store', 'retry-after' => '1' }, []])
  end

  it 'only serves files named by the current manifest' do
    publish('one.js')
    response = client.get('/vite/assets/one.js')
    expect(response.body).to eq 'one.js'
    expect(response['Cache-Control']).to eq 'no-store'

    publish('two.js')
    expect(client.get('/vite/assets/two.js').body).to eq 'two.js'
    expect(client.get('/vite/assets/one.js').status).to eq 404
    expect(client.get('/vite/.vite/manifest.json').status).to eq 404
    expect(client.get('/vite/assets/../.vite/manifest.json').status).to eq 404
    expect(client.get('/vite/assets/%2e%2e/.vite/manifest.json').status).to eq 404
  end

  it 'fails explicitly during a missing or partial build and recovers after a rebuild' do
    publish('one.js')
    expect(client.head('/vite/assets/one.js').status).to eq 200
    manifest.unlink
    expect { build.manifest }.to raise_error(Vite::Development::BuildUnavailable, /build:vite:development/)
    expect(client.get('/vite/assets/one.js').status).to eq 503
    manifest.write('{')
    expect(client.get('/vite/assets/one.js').status).to eq 503
    publish('two.js')
    expect(client.get('/vite/assets/two.js').body).to eq 'two.js'
  end

  it 'leaves test helpers and middleware unchanged' do
    expect(ApplicationController.helpers.method(:javascript_pack_tag).owner).to eq Webpacker::HelperExtensions
    expect(Rails.application.middleware.map(&:klass)).not_to include(described_class)
  end
end
