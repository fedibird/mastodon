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

    source_accounts.map do |account|
      REST::RelationshipSerializer.new(account, root: false, relationships: account_relationships, scope: current_user, scope_name: :current_user)
    end || []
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

  # Same id set as before: primaries are excluded, and a missing or discarded
  # reblog/quote stays absent. Records already loaded for this request are
  # reused; only ids that are not loaded are queried, then preloaded.
  def referenced_status_records
    return @referenced_status_records if defined?(@referenced_status_records)

    ids = referenced_status_ids
    if ids.empty?
      @referenced_status_records = []
      return @referenced_status_records
    end

    loaded = loaded_referenced_statuses(ids)
    missing = ids - loaded.keys
    if missing.any?
      Status.where(id: missing).to_a.each { |status| loaded[status.id] = status }
    end
    records = loaded.values
    needed = records.reject { |status| referenced_associations_ready?(status) }
    Status.preload_cacheable_associations(needed) if needed.any?
    @referenced_status_records = records.sort_by { |status| -status.id }
  end

  def referenced_status_ids
    return @referenced_status_ids if defined?(@referenced_status_ids)

    prepare_references!
    primary_ids = object.statuses.map(&:id)
    ids = object.statuses.flat_map { |status| reference_ids_for(status) }
    ids.compact!
    ids.uniq!
    @referenced_status_ids = ids - primary_ids
  end

  def reference_ids_for(status)
    # reblog_of_id / quote_id are columns. Touching reblog reads quote_id from
    # the preloaded original and does not load that original's quote.
    reblog = status.reblog
    [status.reblog_of_id, status.quote_id, reblog&.quote_id]
  end

  def loaded_referenced_statuses(ids)
    found = {}
    each_related_status do |status|
      found[status.id] = status if ids.include?(status.id)
    end
    found
  end

  def referenced_associations_ready?(status)
    status.association(:account).loaded? && status.association(:status_stat).loaded?
  end

  def source_accounts
    return @source_accounts if defined?(@source_accounts)

    ids = source_account_ids
    available = loaded_accounts_for(ids)
    missing = ids - available.keys
    if missing.any?
      fetched = Account.where(id: missing).to_a
      preload_account_records(fetched)
      fetched.each { |account| available[account.id] = account }
    end
    incomplete = available.values.reject { |account| account_ready?(account) }
    preload_account_records(incomplete)
    @source_accounts = ids.sort.filter_map { |id| available[id] }
  end

  def source_accounts_ids
    @source_accounts_ids ||= source_account_ids.map(&:to_s)
  end

  def source_account_ids
    return @source_account_ids if defined?(@source_account_ids)

    prepare_references!
    @source_account_ids = object.statuses.flat_map(&:account_ids).map(&:to_i).uniq
  end

  def loaded_accounts_for(ids)
    found = {}
    each_related_status do |status|
      account = association_target(status, :account)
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

    ActiveRecord::Associations::Preloader.new.preload(accounts, [:account_stat, :user])
  end

  # Quote rows are not part of the timeline preload. Attach in-page quotes
  # without a query, and load every other quote id in one statement so
  # account_ids does not walk them one by one.
  def prepare_references!
    return if defined?(@references_prepared)

    @references_prepared = true
    known = object.statuses.index_by(&:id)
    pending = []
    object.statuses.each do |status|
      queue_quote(status, known, pending)
      queue_quote(status.reblog, known, pending)
    end
    return if pending.empty?

    found = Status.where(id: pending.map(&:quote_id).uniq).index_by(&:id)
    Status.preload_cacheable_associations(found.values) if found.any?
    pending.each { |status| assign_association(status, :quote, found[status.quote_id]) }
  end

  def queue_quote(status, known, pending)
    return if status.nil? || status.quote_id.nil? || status.association(:quote).loaded?

    known_quote = known[status.quote_id]
    if known_quote
      assign_association(status, :quote, known_quote)
    else
      pending << status
    end
  end

  def each_related_status
    object.statuses.each do |status|
      yield status
      [association_target(status, :reblog), association_target(status, :quote)].compact.each do |related|
        yield related
        nested_quote = association_target(related, :quote)
        yield nested_quote if nested_quote
      end
    end
  end

  def association_target(record, name)
    return nil unless record.association(name).loaded?

    record.public_send(name)
  end

  def assign_association(record, name, target)
    association = record.association(name)
    association.target = target
    association.loaded!
  end

  def status_relationships
    @status_relationships ||= StatusRelationshipsPresenter.new(object.statuses, current_user&.account_id)
  end

  def account_relationships
    @account_relationships ||= AccountRelationshipsPresenter.new(source_accounts_ids, current_user&.account_id)
  end
end
