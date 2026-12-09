# frozen_string_literal: true

class CreateRemoteStatusExpiryMarkers < ActiveRecord::Migration[6.1]
  # Empty table, indexed only on its own columns; no status/tombstone rewrite.
  # Retain markers while the remote account exists, including Redis eviction.
  def change
    create_table :remote_status_expiry_markers do |t|
      t.references :account, null: false, foreign_key: { on_delete: :cascade }, index: false
      t.string :uri_digest, limit: 64, null: false
      t.timestamps

      t.index [:account_id, :uri_digest], unique: true, name: 'index_remote_status_expiry_markers_on_account_and_uri'
    end
  end
end
