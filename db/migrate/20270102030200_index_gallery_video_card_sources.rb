# frozen_string_literal: true

class IndexGalleryVideoCardSources < ActiveRecord::Migration[6.1]
  disable_ddl_transaction!

  def up
    add_index :preview_cards_statuses, [:preview_card_id, :status_id], name: 'index_preview_cards_statuses_on_card_status', algorithm: :concurrently
  end

  def down
    remove_index :preview_cards_statuses, name: 'index_preview_cards_statuses_on_card_status', algorithm: :concurrently
  end
end
