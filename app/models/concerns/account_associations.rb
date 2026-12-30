# frozen_string_literal: true

module AccountAssociations
  extend ActiveSupport::Concern

  included do
    # Local users
    has_one :user, inverse_of: :account, dependent: :destroy

    # Identity proofs
    has_many :identity_proofs, class_name: 'AccountIdentityProof', dependent: :destroy, inverse_of: :account
    has_many :devices, dependent: :destroy, inverse_of: :account

    # Timelines
    has_many :statuses, inverse_of: :account, dependent: :destroy
    has_many :favourites, inverse_of: :account, dependent: :destroy
    has_many :bookmarks, inverse_of: :account, dependent: :destroy
    has_many :emoji_reactions, inverse_of: :account, dependent: :destroy
    has_many :mentions, inverse_of: :account, dependent: :destroy
    has_many :notifications, inverse_of: :account, dependent: :destroy
    has_many :conversations, class_name: 'AccountConversation', dependent: :destroy, inverse_of: :account
    has_many :scheduled_statuses, inverse_of: :account, dependent: :destroy

    # Pinned statuses
    has_many :status_pins, inverse_of: :account, dependent: :destroy
    has_many :pinned_statuses, -> { reorder('status_pins.created_at DESC') }, through: :status_pins, class_name: 'Status', source: :status

    # Endorsements
    has_many :account_pins, inverse_of: :account, dependent: :destroy
    has_many :endorsed_accounts, through: :account_pins, class_name: 'Account', source: :target_account

    # DeleteAccountService deletes these before media. This order covers
    # an account-row destroy that still has drafts left.
    has_many :post_drafts, inverse_of: :account, dependent: :destroy

    # Media
    has_many :media_attachments, dependent: :destroy
    has_many :polls, dependent: :destroy

    # Report relationships
    has_many :reports, dependent: :destroy, inverse_of: :account
    has_many :targeted_reports, class_name: 'Report', foreign_key: :target_account_id, dependent: :destroy, inverse_of: :target_account

    has_many :report_notes, dependent: :destroy
    has_many :custom_filters, inverse_of: :account, dependent: :destroy

    # Moderation notes
    has_many :account_moderation_notes, dependent: :destroy, inverse_of: :account
    has_many :targeted_moderation_notes, class_name: 'AccountModerationNote', foreign_key: :target_account_id, dependent: :destroy, inverse_of: :target_account
    has_many :account_warnings, dependent: :destroy, inverse_of: :account
    has_many :targeted_account_warnings, class_name: 'AccountWarning', foreign_key: :target_account_id, dependent: :destroy, inverse_of: :target_account

    # Lists (that the account is on, not owned by the account)
    has_many :list_accounts, inverse_of: :account, dependent: :destroy
    has_many :lists, through: :list_accounts
    has_many :circle_accounts, inverse_of: :account, dependent: :destroy
    has_many :circles, through: :circle_accounts

    # Lists (owned by the account)
    has_many :owned_lists, class_name: 'List', dependent: :destroy, inverse_of: :account
    has_many :owned_circles, class_name: 'Circle', dependent: :destroy, inverse_of: :account

    # Account migrations
    belongs_to :moved_to_account, class_name: 'Account', optional: true
    has_many :migrations, class_name: 'AccountMigration', dependent: :destroy, inverse_of: :account
    has_many :aliases, class_name: 'AccountAlias', dependent: :destroy, inverse_of: :account

    # Domains
    has_many :favourite_domains, inverse_of: :account, dependent: :destroy

    # Hashtags
    has_and_belongs_to_many :tags
    has_many :favourite_tags, -> { includes(:tag) }, dependent: :destroy, inverse_of: :account
    has_many :featured_tags, -> { includes(:tag) }, dependent: :destroy, inverse_of: :account
    has_many :follow_tags, -> { includes(:tag) }, dependent: :destroy, inverse_of: :account

    # KeywordSubscribes
    has_many :keyword_subscribes, inverse_of: :account, dependent: :destroy

    # DomainSubscribes
    has_many :domain_subscribes, inverse_of: :account, dependent: :destroy

    # Account deletion requests
    has_one :deletion_request, class_name: 'AccountDeletionRequest', inverse_of: :account, dependent: :destroy

    # Follow recommendations
    has_one :follow_recommendation_suppression, inverse_of: :account, dependent: :destroy

    # Account statuses cleanup policy
    has_one :statuses_cleanup_policy, class_name: 'AccountStatusesCleanupPolicy', inverse_of: :account, dependent: :destroy

    # Node
    belongs_to :node, primary_key: :domain, foreign_key: :domain, inverse_of: :accounts, optional: true

    # Affiliations this account publishes when it is a Group actor.
    # This is not the list of groups the account belongs to.
    has_many :group_affiliations,
             foreign_key: :group_account_id,
             dependent: :delete_all,
             inverse_of: :group_account

    # Explicit directory languages. Empty means unset.
    has_many :group_languages, dependent: :delete_all, inverse_of: :account

    include AccountGroupAdministration

    # TagAccountMute
    has_many :tag_account_mute_relationships, class_name: 'TagAccountMute', inverse_of: :account, dependent: :destroy
    has_many :mute_tags, through: :tag_account_mute_relationships, source: :tag
  end

  def permitted_group_statuses(account)
    return Status.none if !group? || !account.nil? && (blocking?(account) || (account.domain.present? && domain_blocking?(account.domain)))

    visibility = [:public, :unlisted]
    visibility.push(:private) if account&.following?(self)

    # A simple CASE never matches NULL, so a group's own post was dropped.
    scope = Status.unscoped
                  .where(id:
                    Status.reorder(nil)
                          .where(account_id: id)
                          .where(visibility: visibility)
                          .select('CASE WHEN reblog_of_id IS NULL THEN id ELSE reblog_of_id END')
                  )
    scope = scope.where.not(account_id: account.excluded_from_timeline_account_ids) unless account.nil?
    scope
  end
end
