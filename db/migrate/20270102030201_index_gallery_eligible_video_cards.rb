# frozen_string_literal: true

class IndexGalleryEligibleVideoCards < ActiveRecord::Migration[6.1]
  disable_ddl_transaction!

  def up
    add_index :preview_cards, :id, where: %q{type = 2 AND url ~* '^https://[^/?#@]+([/?#]|$)'}, name: 'index_preview_cards_on_gallery_video', algorithm: :concurrently
  end

  def down
    remove_index :preview_cards, name: 'index_preview_cards_on_gallery_video', algorithm: :concurrently
  end
end
