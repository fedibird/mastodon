# frozen_string_literal: true

# The existing unique pair starts with a different column. Status cleanup
# and the cascading foreign key both look up the removed status by this key.
class IndexStatusPinsOnStatusId < ActiveRecord::Migration[6.1]
  disable_ddl_transaction!

  def up
    add_index :status_pins, :status_id, algorithm: :concurrently
  end

  def down
    remove_index :status_pins, name: :index_status_pins_on_status_id, algorithm: :concurrently
  end
end
