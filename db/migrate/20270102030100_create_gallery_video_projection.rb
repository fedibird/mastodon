# frozen_string_literal: true

class CreateGalleryVideoProjection < ActiveRecord::Migration[6.1]
  def change
    create_table :gallery_video_candidates, id: false do |t|
      t.bigint :status_id, null: false
      t.bigint :preview_card_id, null: false
      t.bigint :account_id, null: false
      t.index [:status_id, :preview_card_id], unique: true, name: 'index_gallery_video_candidates_on_pair'
      t.index [:account_id, :status_id], order: { status_id: :desc }, name: 'index_gallery_video_candidates_on_account_status'
      t.index [:preview_card_id, :status_id], name: 'index_gallery_video_candidates_on_card_status'
    end

    create_table :gallery_video_projection_states do |t|
      t.boolean :ready, null: false, default: false
      t.boolean :backfill_complete, null: false, default: false
      t.bigint :last_card_id, null: false, default: 0
      t.bigint :last_status_id, null: false, default: 0
      t.boolean :reconcile_complete, null: false, default: false
      t.bigint :last_reconcile_card_id, null: false, default: 0
      t.bigint :last_reconcile_status_id, null: false, default: 0
      t.check_constraint 'id = 1', name: 'gallery_video_projection_singleton'
    end
  end
end
