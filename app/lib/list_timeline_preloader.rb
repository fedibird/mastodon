# frozen_string_literal: true

# List REST pages have a relationships presenter (including compact pages).
# Muted conversations use conversation_id and filters use the tags themselves.
# Avoid loading conversation rows, every tag's account mutes and reply trees.
class ListTimelinePreloader
  ASSOCIATIONS = [
    :application,
    :media_attachments,
    :status_stat,
    :status_expire,
    :unresolve_status_reference_param,
    :preview_cards,
    :preloadable_poll,
    :generator,
    :tags,
    {
      external_status_projection: ExternalBridge::Presentation::PRELOAD,
      references: { account: :account_stat },
      account: [:account_stat, :moved_to_account],
      active_mentions: { account: :moved_to_account },
    },
  ].freeze

  class << self
    def call(records, user)
      return records if records.empty?

      preload(records, :reblog)
      # Keep both model instances if an original also occurs on this page.
      statuses = records + records.filter_map(&:reblog)
      preload(statuses, ASSOCIATIONS)

      authors = statuses.filter_map(&:account).uniq(&:object_id)
      preload(authors.select(&:local?), user: :role)
      # Only the unlisted fallback in compute_searchability checks NodeInfo.
      preload(statuses.select { |s| s.unlisted_visibility? && s.searchability.nil? }.filter_map(&:account), :node)
      preload(statuses.select { |s| s.limited_visibility? && s.account_id == user.account_id && s.reply? }, :thread)

      EmojiMutes::IdentityBreakdown.prepare(records, user)
      records
    end

    private

    def preload(records, associations)
      return if records.empty?

      ActiveRecord::Associations::Preloader.new(records: records, associations: associations).call
    end
  end
end
