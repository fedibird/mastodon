# frozen_string_literal: true

require 'rails_helper'

describe Admin::DashboardController, type: :controller do
  render_views

  describe 'GET #index' do
    before { sign_in user_with_role('Owner') }

    context 'with the database schema check enabled' do
      before do
        stub_const('Admin::SystemCheck::ACTIVE_CHECKS', [Admin::SystemCheck::DatabaseSchemaCheck])
      end

      it 'renders without a warning when the test schema is current' do
        get :index

        expect(response).to have_http_status(:ok)
        expect(response.body).not_to include('flash-message-stack')
      end

      it 'renders a warning when migrations are pending' do
        migration_context = instance_double(ActiveRecord::MigrationContext, needs_migration?: true)
        allow(ActiveRecord::Base.connection_pool).to receive(:migration_context).and_return(migration_context)

        get :index

        expect(response).to have_http_status(:ok)
        expect(response.body).to include('flash-message-stack')
      end
    end

    it 'renders multiple system check messages' do
      allow(Admin::SystemCheck).to receive(:perform).and_return([
        Admin::SystemCheck::Message.new(:database_schema_check),
        Admin::SystemCheck::Message.new(:rules_check, nil, admin_rules_path),
        Admin::SystemCheck::Message.new(:sidekiq_process_check, 'foo, bar'),
      ])

      get :index

      expect(response).to have_http_status(200)
    end
  end
end
