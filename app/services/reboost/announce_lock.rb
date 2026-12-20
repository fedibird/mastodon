# frozen_string_literal: true

module Reboost
  # Announce and Undo for one actor and one original status share this key.
  module AnnounceLock
    module_function

    # A reference Undo cannot know the original until the first Announce
    # commits. Acquire this key before the actor+original key on both paths.
    def activity_key(account_id, uri)
      "reboost:announce:#{account_id}:activity:#{Digest::SHA256.hexdigest(uri)}"
    end

    def key(account_id, status_id)
      "reboost:announce:#{account_id}:status:#{status_id}"
    end
  end
end
