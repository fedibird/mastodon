# frozen_string_literal: true

class GalleryVideoProjectionState < ApplicationRecord
  def self.ready?
    exists?(id: 1, ready: true, backfill_complete: true, reconcile_complete: true)
  end
end
