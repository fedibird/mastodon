# frozen_string_literal: true

class InstallGalleryVideoProjectionSync < ActiveRecord::Migration[6.1]
  def up
    safety_assured do
      execute "SET LOCAL lock_timeout = '2s'"
      execute "SET LOCAL statement_timeout = '15s'"
      execute GalleryVideoProjection::Schema::DEFINITIONS_SQL
    end
  end

  def down
    safety_assured do
      execute "SET LOCAL lock_timeout = '2s'"
      execute "SET LOCAL statement_timeout = '15s'"
      execute GalleryVideoProjection::Schema::REMOVE_SQL
    end
  end
end
