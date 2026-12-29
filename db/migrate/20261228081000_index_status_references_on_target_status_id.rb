# frozen_string_literal: true

# The existing unique pair starts with a different column. Status cleanup
# and the cascading foreign key both look up the removed status by this key.
class IndexStatusReferencesOnTargetStatusId < ActiveRecord::Migration[6.1]
  disable_ddl_transaction!

  def up
    add_index :status_references, :target_status_id, algorithm: :concurrently
  end

  def down
    remove_index :status_references, name: :index_status_references_on_target_status_id, algorithm: :concurrently
  end
end
