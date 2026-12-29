# frozen_string_literal: true

class REST::CompactStatusesSerializer < ActiveModel::Serializer
  attribute :statuses
  attribute :referenced_statuses
  attribute :accounts
  attribute :relationships

  def current_user?
    !current_user.nil?
  end

  def statuses
    object.statuses.map { |status| serialize_status(status) } || []
  end

  def referenced_statuses
    referenced_status_records.map { |status| serialize_status(status) } || []
  end

  def accounts
    source_accounts.map do |account|
      REST::AccountSerializer.new(account, root: false, scope: current_user, scope_name: :current_user)
    end || []
  end

  def relationships
    return [] unless current_user?

    visibility = {}
    source_accounts.map do |account|
      REST::RelationshipSerializer.new(account, root: false, relationships: account_relationships, viewer_visibility: visibility, scope: current_user, scope_name: :current_user)
    end || []
  end

  def source_accounts
    return @source_accounts if defined?(@source_accounts)

    ids = source_account_ids
    available = loaded_accounts_for(ids)
    missing = ids - available.keys
    if missing.any?
      fetched = Account.where(id: missing).to_a
      fetched.each { |account| available[account.id] = account }
    end
    preload_account_records(available.values)
    @source_accounts = ids.sort.filter_map { |id| available[id] }
  end

  private

  def serialize_status(status)
    REST::StatusSerializer.new(
      status,
      root: false,
      relationships: status_relationships,
      account_tag_pages: status_relationships.account_tag_pages,
      account_relationships: account_relationships,
      application_name: instance_options[:application_name],
      compact: true,
      scope: current_user,
      scope_name: :current_user
    )
  end

  # Referenced rows stay on Status.where, which is recent + kept + not expired.
  # A primary that the profile feed loaded with include_expired is not a quote
  # target: quote? follows the association scope, not membership in the page.
  def referenced_status_records
    return @referenced_status_records if defined?(@referenced_status_records)

    ids = referenced_status_ids
    if ids.empty?
      @referenced_status_records = []
      return @referenced_status_records
    end

    records = Status.where(id: ids).to_a
    if records.any?
      Status.preload_cacheable_associations(records)
      preload_association(records, :quote)
      preload_association(records, :reblog)
    end
    @referenced_status_records = records
  end

  def referenced_status_ids
    return @referenced_status_ids if defined?(@referenced_status_ids)

    preload_reference_associations!
    primary_ids = object.statuses.map(&:id)
    ids = object.statuses.flat_map { |status| reference_ids_for(status) }
    ids.compact!
    ids.uniq!
    @referenced_status_ids = ids - primary_ids
  end

  def reference_ids_for(status)
    reblog = status.reblog
    [status.reblog_of_id, status.quote_id, reblog&.quote_id]
  end

  def source_accounts_ids
    @source_accounts_ids ||= source_account_ids.map(&:to_s)
  end

  def source_account_ids
    return @source_account_ids if defined?(@source_account_ids)

    preload_reference_associations!
    @source_account_ids = object.statuses.flat_map(&:account_ids).map(&:to_i).uniq
  end

  def loaded_accounts_for(ids)
    found = {}
    each_related_status do |status|
      account = loaded_association(status, :account)
      next unless account && ids.include?(account.id)
      next if found[account.id] && account_ready?(found[account.id])

      found[account.id] = account
    end
    found
  end

  def account_ready?(account)
    account.association(:account_stat).loaded? && account.association(:user).loaded?
  end

  def preload_account_records(accounts)
    return if accounts.empty?

    incomplete = accounts.reject { |account| account_ready?(account) }
    ActiveRecord::Associations::Preloader.new(records: incomplete, associations: [:account_stat, :user]).call if incomplete.any?
    return unless TimelineLinkLookups.profiles

    ActiveRecord::Associations::Preloader.new(records: accounts, associations: :moved_to_account).call
    local = accounts.select(&:local?)
    ActiveRecord::Associations::Preloader.new(records: local, associations: { user: :role }).call if local.any?
  end

  # Batch-load reblog and quote through their association reflections.
  # Already-loaded targets, including a scoped nil, are left alone.
  def preload_reference_associations!
    return if defined?(@references_preloaded)

    @references_preloaded = true
    preload_association(object.statuses, :reblog)
    preload_association(object.statuses, :quote)
    reblogs = object.statuses.filter_map { |status| status.reblog if status.association(:reblog).loaded? }
    preload_association(reblogs, :quote)
  end

  def preload_association(records, name)
    pending = Array(records).select { |record| preload_association?(record, name) }
    return if pending.empty?

    ActiveRecord::Associations::Preloader.new(records: pending, associations: name).call
  end

  def preload_association?(record, name)
    return false if record.nil? || record.association(name).loaded?

    record.read_attribute(record.association(name).reflection.foreign_key).present?
  end

  def each_related_status
    object.statuses.each do |status|
      yield status
      [loaded_association(status, :reblog), loaded_association(status, :quote)].compact.each do |related|
        yield related
        nested_quote = loaded_association(related, :quote)
        yield nested_quote if nested_quote
      end
    end
  end

  def loaded_association(record, name)
    return nil unless record.association(name).loaded?

    record.public_send(name)
  end

  def status_relationships
    @status_relationships ||= StatusRelationshipsPresenter.new(object.statuses, current_user&.account_id)
  end

  def account_relationships
    @account_relationships ||= AccountRelationshipsPresenter.new(source_accounts_ids, current_user&.account_id, batch_cache: true)
  end
end
