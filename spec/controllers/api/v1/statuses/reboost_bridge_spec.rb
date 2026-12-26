# frozen_string_literal: true

require 'rails_helper'
require 'tempfile'

describe Api::V1::Statuses::ReblogsController do
  render_views

  let(:user) { Fabricate(:user) }
  let(:status) { Fabricate(:status, account: user.account) }
  let(:token) { Fabricate(:accessible_access_token, resource_owner_id: user.id, scopes: 'write:statuses', application: Fabricate(:application)) }

  before { allow(controller).to receive(:doorkeeper_token).and_return(token) }

  around do |example|
    Tempfile.create do |file|
      original = ENV['REBOOST_BRIDGE_STATE']
      begin
        ENV['REBOOST_BRIDGE_STATE'] = file.path
        File.write(file.path, phase)
        example.run
      ensure
        ENV['REBOOST_BRIDGE_STATE'] = original
      end
    end
  end

  context 'with standby workers' do
    let(:phase) { 'standby' }

    it 'refuses writes if traffic is routed to the bridge too early' do
      post :create, params: { status_id: status.id }
      expect(response).to have_http_status(503)
      post :destroy, params: { status_id: status.id }
      expect(response).to have_http_status(503)
      expect(status.reblogs).to be_empty
      expect(ReboostOperation.count).to eq(0)
    end
  end

  context 'after rollback to ready' do
    let(:phase) { 'ready' }

    it 'keeps the wrapper on explicit reboost and still permits withdrawal' do
      post :create, params: { status_id: status.id }
      expect(response).to have_http_status(200)
      wrapper = status.reblogs.sole
      post :create, params: { status_id: status.id, reboost: true }
      expect(response).to have_http_status(403)
      expect(status.reblogs.reload.sole.id).to eq(wrapper.id)
      post :destroy, params: { status_id: status.id }
      expect(response).to have_http_status(200)
      operation = ReboostOperation.find_by!(old_status_id: wrapper.id)
      expect(operation.state).to eq('cancelled')
      expect(operation.removal_finished_at).to be_present
    end
  end
end
