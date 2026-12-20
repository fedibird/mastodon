# frozen_string_literal: true

class AddRemoteReboostHoldDelivery < ActiveRecord::Migration[6.1]
  def change
    add_column :remote_reboost_holds, :apply_enqueued_at, :datetime
    add_column :remote_reboost_holds, :delivery_options, :jsonb, default: {}, null: false
  end
end
