# frozen_string_literal: true

class CreateOnlineActivityMinutes < ActiveRecord::Migration[7.2]
  def change
    create_table :online_activity_minutes, id: false do |t|
      t.bigint :minute, null: false
      t.integer :streaming, :api, :reading, :interaction, null: false

      t.index :minute, unique: true
    end
  end
end
