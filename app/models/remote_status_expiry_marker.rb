# frozen_string_literal: true

require 'digest'

# An authenticated expiry Delete for a Note we have not received yet.
# Unlike Tombstone, this only suppresses a Create by the same account.
# The digest bounds indexed data and does not store the raw remote URI.
class RemoteStatusExpiryMarker < ApplicationRecord
  belongs_to :account

  def self.record!(account, uri)
    create_or_find_by!(account_id: account.id, uri_digest: Digest::SHA256.hexdigest(uri))
  end

  def self.recorded?(account, uri)
    exists?(account_id: account.id, uri_digest: Digest::SHA256.hexdigest(uri))
  end
end
