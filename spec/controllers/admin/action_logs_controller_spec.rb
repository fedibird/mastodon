# frozen_string_literal: true

require 'rails_helper'

describe Admin::ActionLogsController, type: :controller do
  describe 'GET #index' do
    render_views

    it 'lists administrative accounts once and excludes ordinary users from the actor filter' do
      owner = user_with_role('Owner')
      member = Fabricate(:user)
      2.times { Fabricate('Admin::ActionLog', account: owner.account, action: 'silence', target: member.account) }
      sign_in owner
      get :index

      options = Nokogiri::HTML(response.body).css('select#account_id option').map { |option| option['value'] }
      expect(options.count(owner.account_id.to_s)).to eq(1)
      expect(options).not_to include(member.account_id.to_s)
    end

    it 'returns 200' do
      sign_in user_with_role('Owner')
      get :index, params: { page: 1 }

      expect(response).to have_http_status(200)
    end
  end
end
