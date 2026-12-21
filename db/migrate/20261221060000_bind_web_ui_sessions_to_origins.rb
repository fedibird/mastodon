# frozen_string_literal: true

class BindWebUiSessionsToOrigins < ActiveRecord::Migration[6.1]
  def up
    # Only the timeout is raw SQL. Keep both column additions checked.
    safety_assured { execute "SET LOCAL lock_timeout = '3s'" }
    add_column :oauth_access_tokens, :requires_session, :boolean
    add_column :session_activations, :issued_origin, :string
  end

  def down
    raise ActiveRecord::IrreversibleMigration, 'Revoke and drain bound sessions before separately retiring these columns'
  end
end
