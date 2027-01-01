# frozen_string_literal: true

# The active account timeline index excludes expired posts. The owner can
# still read those posts; index only the complementary kept/expired range.
class IndexExpiredStatusesForAccountMedia < ActiveRecord::Migration[6.1]
  disable_ddl_transaction!

  INDEX_NAME = :index_statuses_on_account_id_and_id_expired

  def up
    add_index :statuses, [:account_id, :id], order: { id: :desc },
              where: 'deleted_at IS NULL AND expired_at IS NOT NULL',
              name: INDEX_NAME, algorithm: :concurrently
  end

  def down
    remove_index :statuses, name: INDEX_NAME, algorithm: :concurrently
  end
end
