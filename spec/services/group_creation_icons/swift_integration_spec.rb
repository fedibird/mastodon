# frozen_string_literal: true

require 'rails_helper'
require 'fog/openstack'
require 'cgi'

RSpec.describe GroupCreationIcons::Swift do
  let(:swift_url) { 'https://swift.example.test/v1/AUTH_fixture' }
  let(:auth_url) { 'https://identity.example.test/v3/auth/tokens' }
  let(:token) { 'fixture-token' }
  let(:expires_at) { 1.day.from_now.utc.iso8601 }
  let(:headers) { { 'X-Auth-Token' => token } }
  let(:key) { GroupCreationIcons.generate_key }
  let(:object_url) { "#{swift_url}/private-icons/#{CGI.escape(GroupCreationIcons.relative_path(key))}" }
  let(:credentials) do
    {
      provider: 'OpenStack',
      openstack_username: 'fixture',
      openstack_api_key: 'fixture-password',
      openstack_auth_url: 'https://identity.example.test/v3',
      openstack_project_id: 'fixture-project',
      openstack_domain_name: 'default',
      openstack_region: 'RegionOne',
    }
  end

  shared_examples 'Swift storage operations' do
    it 'checks the container ACL and uses real Fog object operations and NotFound mapping' do
      stub_request(:head, "#{swift_url}/private-icons").with(headers: headers, query: { 'format' => 'json' }).to_return(status: 204, headers: { 'X-Container-Read' => '' })
      upload = stub_request(:put, object_url).with(body: 'png', headers: headers.merge('Content-Type' => 'image/png')).to_return(status: 201)
      stub_request(:head, object_url).with(headers: headers).to_return({ status: 200, headers: { 'Content-Length' => '3' } }, { status: 200, headers: { 'Content-Length' => '3' } }, { status: 404 })
      stub_request(:get, object_url).with(headers: headers).to_return(status: 200, headers: { 'Content-Type' => 'image/png' }, body: 'png')
      stub_request(:delete, object_url).with(headers: headers).to_return(status: 204)

      storage.write(key, StringIO.new('png'), content_type: 'image/png')
      expect(upload).to have_been_requested.once
      expect(storage.read(key)).to eq 'png'
      expect(storage.exist?(key)).to be true
      expect(storage.delete(key)).to eq :deleted
      expect(storage.exist?(key)).to be false
    end

    it 'rejects public container ACLs without uploading' do
      stub_request(:head, "#{swift_url}/private-icons").with(headers: headers, query: { 'format' => 'json' }).to_return(status: 204, headers: { 'X-Container-Read' => '.r:*' })

      expect { storage.write(key, StringIO.new('png'), content_type: 'image/png') }.to raise_error(GroupCreationIcons::ConfigurationError)
      expect(a_request(:put, object_url)).not_to have_been_made
    end

    it 'passes pagination options and parses the Swift JSON listing' do
      first_key = GroupCreationIcons.relative_path(key)
      second_key = GroupCreationIcons.relative_path(GroupCreationIcons.generate_key)
      base_query = { 'format' => 'json', 'prefix' => 'group-creation-icons/', 'limit' => '1' }
      listing = "#{swift_url}/private-icons"
      old = 2.days.ago.utc.iso8601
      stub_request(:get, listing).with(headers: headers, query: base_query).to_return(status: 200, headers: { 'Content-Type' => 'application/json' }, body: [{ name: first_key, last_modified: old }].to_json)
      stub_request(:get, listing).with(headers: headers, query: base_query.merge('marker' => first_key)).to_return(status: 200, headers: { 'Content-Type' => 'application/json' }, body: [{ name: second_key, last_modified: old }].to_json)
      stub_request(:get, listing).with(headers: headers, query: base_query.merge('marker' => second_key)).to_return(status: 200, headers: { 'Content-Type' => 'application/json' }, body: '[]')
      stub_request(:delete, "#{swift_url}/private-icons/#{CGI.escape(second_key)}").with(headers: headers).to_return(status: 204)

      expect(storage.sweep_unreferenced(older_than: 1.day, now: Time.current, page_size: 1) { |name| name == key }).to eq 1
    end

    it 'uploads, reads, signs and deletes a Paperclip attachment via Swift' do
      object_path = 'synthetic.gif'
      file_url = "#{swift_url}/media/#{object_path}"
      fixture = Rails.root.join('spec/fixtures/files/avatar.gif')
      stub_request(:put, file_url).with(headers: headers.merge('Content-Type' => 'image/gif'), body: fixture.binread).to_return(status: 201)
      stub_request(:head, file_url).with(headers: headers).to_return({ status: 200, headers: { 'Content-Length' => fixture.size.to_s } }, { status: 404 })
      stub_request(:get, file_url).with(headers: headers).to_return(status: 200, headers: { 'Content-Type' => 'image/gif' }, body: fixture.binread)
      stub_request(:delete, file_url).with(headers: headers).to_return(status: 204)

      attachment = Paperclip::Attachment.new(:file, MediaAttachment.new(file_file_name: object_path), storage: :fog,
                                            fog_credentials: credentials.merge(openstack_temp_url_key: 'fixture-signing-key'),
                                            fog_directory: 'media', path: object_path, styles: {})
      attachment.queued_for_write[:original] = Paperclip.io_adapters.for(Rack::Test::UploadedFile.new(fixture, 'image/gif', true))
      attachment.flush_writes

      expect(attachment.exists?).to be true
      Tempfile.create(['paperclip-swift', '.gif']) do |destination|
        attachment.copy_to_local_file(:original, destination.path)
        expect(File.binread(destination.path)).to eq fixture.binread
      end
      signed = URI.parse(attachment.expiring_url(1.hour.from_now))
      expect(signed.path).to eq "/v1/AUTH_fixture/media/#{object_path}"
      expect(URI.decode_www_form(signed.query).to_h).to include('temp_url_sig', 'temp_url_expires')
      attachment.queued_for_delete << object_path
      attachment.flush_deletes
      expect(attachment.exists?).to be false
    end
  end

  context 'with Keystone v3 authentication' do
    let(:storage) { described_class.new(container: 'private-icons', public_container: 'media', service: Fog::Storage.new(credentials)) }

    before do
      stub_request(:post, auth_url).to_return(
        status: 201,
        headers: { 'X-Subject-Token' => token, 'Content-Type' => 'application/json' },
        body: {
          token: {
            expires_at: expires_at,
            project: { id: 'fixture-project', name: 'fixture' },
            user: { id: 'fixture-user', name: 'fixture' },
            catalog: [{ type: 'object-store', name: 'swift', endpoints: [{ interface: 'public', region: 'RegionOne', url: swift_url }] }],
          },
        }.to_json
      )
    end

    include_examples 'Swift storage operations'
  end

  context 'with Keystone v2 tenant authentication' do
    let(:credentials) do
      super().merge(openstack_auth_url: 'https://identity.example.test/v2.0', openstack_tenant: 'fixture-tenant', openstack_project_name: 'fixture-tenant')
    end
    let(:storage) do
      ClimateControl.modify(
        GROUP_CREATION_ICON_SWIFT_CONTAINER: 'private-icons',
        GROUP_CREATION_ICON_SWIFT_PUBLIC: 'false',
        SWIFT_CONTAINER: 'media',
        GROUP_CREATION_ICON_SWIFT_AUTH_URL: credentials.fetch(:openstack_auth_url),
        GROUP_CREATION_ICON_SWIFT_USERNAME: credentials.fetch(:openstack_username),
        GROUP_CREATION_ICON_SWIFT_PASSWORD: credentials.fetch(:openstack_api_key),
        GROUP_CREATION_ICON_SWIFT_PROJECT_ID: credentials.fetch(:openstack_project_id),
        GROUP_CREATION_ICON_SWIFT_TENANT: credentials.fetch(:openstack_tenant),
        GROUP_CREATION_ICON_SWIFT_DOMAIN_NAME: credentials.fetch(:openstack_domain_name),
        GROUP_CREATION_ICON_SWIFT_REGION: credentials.fetch(:openstack_region)
      ) { described_class.from_env }
    end

    before do
      stub_request(:post, 'https://identity.example.test/v2.0/tokens').with(body: {
        auth: {
          passwordCredentials: { username: 'fixture', password: 'fixture-password' },
          tenantName: 'fixture-tenant',
        },
      }.to_json).to_return(
        status: 200,
        headers: { 'Content-Type' => 'application/json' },
        body: {
          access: {
            token: { id: token, expires: expires_at, tenant: { id: 'fixture-project', name: 'fixture-tenant' } },
            user: { id: 'fixture-user', name: 'fixture' },
            serviceCatalog: [{ type: 'object-store', name: 'swift', endpoints: [{ region: 'RegionOne', publicURL: swift_url }] }],
          },
        }.to_json
      )
    end

    include_examples 'Swift storage operations'
  end
end
