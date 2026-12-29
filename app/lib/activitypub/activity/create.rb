# frozen_string_literal: true

class ActivityPub::Activity::Create < ActivityPub::Activity
  def perform
    @account.schedule_refresh_if_stale!

    dereference_object!

    case @object['type']
    when 'EncryptedMessage'
      create_encrypted_message
    else
      create_status
    end
  rescue Mastodon::RejectPayload
    reject_payload!
  end

  private

  def create_encrypted_message
    return reject_payload! if non_matching_uri_hosts?(@account.uri, object_uri) || @options[:delivered_to_account_id].blank?

    target_account = Account.find(@options[:delivered_to_account_id])
    target_device  = target_account.devices.find_by(device_id: @object.dig('to', 'deviceId'))

    return if target_device.nil?

    target_device.encrypted_messages.create!(
      from_account: @account,
      from_device_id: @object.dig('attributedTo', 'deviceId'),
      type: @object['messageType'],
      body: @object['cipherText'],
      digest: @object.dig('digest', 'digestValue'),
      message_franking: message_franking.to_token
    )
  end

  def message_franking
    MessageFranking.new(
      hmac: @object.dig('digest', 'digestValue'),
      original_franking: @object['messageFranking'],
      source_account_id: @account.id,
      target_account_id: @options[:delivered_to_account_id],
      timestamp: Time.now.utc
    )
  end

  def reject_pattern
    return @reject_pattern if defined?(@reject_pattern)

    @reject_pattern = Setting.reject_pattern
  end

  def reject_pattern?(text)
    reject_pattern.present? && text&.match?(reject_pattern)
  end

  def create_status
    return reject_payload! if unsupported_object_type? || non_matching_uri_hosts?(@account.uri, object_uri) || tombstone_exists? || !related_to_local_activity? || reject_pattern?(content)

    with_redis_lock("create:#{object_uri}") do
      return if delete_arrived_first?(object_uri) || RemoteStatusExpiryMarker.recorded?(@account, object_uri)

      @status = find_existing_status

      # A retained expired status is not a new post or a new audience delivery.
      return if @status&.expired? || poll_vote?

      if @status.nil?
        process_status
      else
        postprocess_audience_and_deliver if @options[:delivered_to_account_id].present?
        retry_conversation_recovery
      end

      # Record inbound mention/reply/quote contacts toward local accounts. Runs
      # for both a freshly processed status and a re-delivery of an existing one,
      # so a re-delivery repairs a ledger event a transient recorder failure
      # missed. Idempotent via stable source_event_keys.
      record_inbound_status_signals(@status)
    end

    @status
  end

  # Record the remote author's inbound contacts toward local accounts carried by
  # this status: a reply to a local account, mentions of local accounts, and a
  # quote of a local account's status. Recording is failure-tolerant.
  def record_inbound_status_signals(status)
    return if status.nil? || status.account_id != @account.id

    record_inbound_reply(status)
    record_inbound_mentions(status)
    record_inbound_quote(status)
  end

  def record_inbound_reply(status)
    return unless status.reply? && status.in_reply_to_account_id.present?

    target = Account.find_by(id: status.in_reply_to_account_id)
    return if target.nil? || !target.local?

    Moderation::EventRecorder.record_interaction(
      actor: @account,
      target: target,
      event_type: :reply,
      status: status,
      source_record: status,
      source_event_key: "activitypub_reply:#{status.uri}"
    )
  end

  def record_inbound_mentions(status)
    status.mentions.where(silent: false).includes(:account).find_each do |mention|
      account = mention.account
      next if account.nil? || !account.local?
      # The replied-to account is recorded as a reply, not a mention.
      next if account.id == status.in_reply_to_account_id

      Moderation::EventRecorder.record_interaction(
        actor: @account,
        target: account,
        event_type: :mention,
        status: status,
        source_record: mention
      )
    end
  end

  def record_inbound_quote(status)
    return if status.quote_id.blank?

    quoted = status.quote
    return if quoted&.account.nil? || !quoted.account.local?

    Moderation::EventRecorder.record_interaction(
      actor: @account,
      target: quoted.account,
      event_type: :quote,
      status: status,
      source_record: status,
      source_event_key: "activitypub_quote:#{status.uri}"
    )
  end

  def audience_to
    compact_audience(@object['to'] || @json['to'])
  end

  def audience_cc
    compact_audience(@object['cc'] || @json['cc'])
  end

  # as_array(nil) is [nil]. That placeholder is not an audience, so a missing
  # to/cc is empty and stays personal instead of becoming direct.
  def compact_audience(value)
    as_array(value).filter_map { |item| value_or_id(item).presence }
  end

  def empty_audience?
    audience_to.empty? && audience_cc.empty?
  end

  def local_inbox_recipient
    return @local_inbox_recipient if defined?(@local_inbox_recipient)

    account_id = @options[:delivered_to_account_id]
    @local_inbox_recipient = account_id.present? ? Account.local.find_by(id: account_id) : nil
  end

  # Shared inbox, fetch, and a bearcap token do not grant view access.
  # Only an HTTP-authenticated personal inbox delivery does: delivery is set
  # by the signed inbox pipeline, and delivered_to is the local inbox owner.
  def legitimate_personal_inbox_delivery?
    @options[:delivery] == true && local_inbox_recipient.present?
  end

  def process_status
    @tags         = []
    @mentions     = []
    @params       = {}
    @object_links = []

    process_link_tags
    process_status_params

    raise Mastodon::RejectPayload if MediaAttachment.where(id: @params[:media_attachment_ids]).where(blurhash: Setting.reject_blurhash.split(/\r\n/).filter(&:present?).uniq).present?
    raise Mastodon::RejectPayload if reject_pattern?(MediaAttachment.where(id: @params[:media_attachment_ids]).pluck(:description).join('\n'))

    process_expiry_params
    process_tags
    process_audience

    ApplicationRecord.transaction do
      @params[:conversation] = remote_conversation_stub(@deferred_context) if @deferred_context
      @status = Status.create!(@params)
      attach_tags(@status)
      attach_mentions(@status)
    end

    resolve_references(@status, @mentions, @object['references'])
    resolve_thread(@status)
    fetch_replies(@status)
    update_status_index(@status)
    distribute(@status)
    distribute_group(@status)
    forward_for_conversation
    forward_for_reply
    expire_queue_action
    schedule_conversation_recovery if @deferred_context
  end

  def update_status_index(status)
    StatusesIndex.import status if Chewy.enabled?
  rescue
    # Do nothing when the index server is down
  end

  def find_existing_status
    # Check the exact, actor-owned URI first, including retained expired rows.
    # Keep the legacy local/fragment lookup and atomUri fallback for old posts.
    status = Status.include_expired.find_by(uri: object_uri, account: @account)
    return status if status

    status = status_from_uri(object_uri) if object_uri.include?('#') || ActivityPub::TagManager.instance.local_uri?(object_uri)
    return status if status&.account_id == @account.id

    Status.include_expired.find_by(uri: @object['atomUri'], account: @account) if @object['atomUri'].present?
  end

  def process_status_params
    # Remote name and remote object type stay out of post_title and
    # ap_object_type. A remote Page is still the existing converted Note.
    # Dates come from the dereferenced object. Equality of published and
    # updated is a first-fetch rule; Update keeps its own edited_at comparison.
    @status_parser = ActivityPub::Parser::StatusParser.new(@json, object: @object)

    @params = begin
      {
        uri: object_uri,
        url: object_url || object_uri,
        account: @account,
        text: add_compatible_content(text_from_content || ''),
        language: detected_language,
        spoiler_text: converted_object_type? ? '' : (text_from_summary || ''),
        created_at: @status_parser.created_at,
        edited_at: edited_at_for_first_fetch,
        override_timestamps: @options[:override_timestamps],
        reply: @object['inReplyTo'].present?,
        sensitive: @account.sensitized? || @object['sensitive'] || false,
        visibility: visibility_from_audience_with_correction,
        searchability: searchability,
        thread: replied_to_status,
        conversation: conversation_from_context,
        media_attachment_ids: process_attachments.take(Setting.attachments_max).map(&:id),
        poll: process_poll,
        quote: quote,
        generator: generator,
        fetch: !@options[:delivery],
      }
    end
  end

  def process_audience
    super
    grant_personal_inbox_limited_access!
  end

  def grant_personal_inbox_limited_access!
    return unless @params[:visibility] == :personal && empty_audience? && legitimate_personal_inbox_delivery?

    recipient = local_inbox_recipient
    # Mention tags outside the empty audience are not view permission.
    # A tag naming the inbox owner is still not an audience, so it stays silent.
    @mentions.select! { |mention| mention.account_id == recipient.id }
    @mentions.each { |mention| mention.silent = true }
    @mentions << Mention.new(account: recipient, silent: true) if @mentions.empty?
    @params[:visibility] = :limited
  end

  def postprocess_audience_and_deliver
    if @status.personal_visibility? && empty_audience?
      promote_personal_inbox_delivery!
    else
      super
    end
  end

  # Runs inside create:URI. A personal row is promoted only when this
  # activity's exact URI is owned by the authenticated actor and every
  # stored mention is that inbox recipient. Other mentions are left in place.
  def promote_personal_inbox_delivery!
    return unless @status.account_id == @account.id && @status.uri == object_uri
    return unless legitimate_personal_inbox_delivery?

    recipient = local_inbox_recipient
    return if @status.mentions.where.not(account_id: recipient.id).exists?

    mention = @status.mentions.find_by(account_id: recipient.id)
    if mention
      mention.update!(silent: true) unless mention.silent?
    else
      @status.mentions.create!(account: recipient, silent: true)
    end
    @status.update!(visibility: :limited)

    return unless recipient.following?(@account)

    if @account.high_priority?
      PriorityFeedInsertWorker.perform_async(@status.id, recipient.id, 'home')
    else
      FeedInsertWorker.perform_async(@status.id, recipient.id, 'home')
    end
  end

  def edited_at_for_first_fetch
    edited = @status_parser.edited_at
    return if edited.nil?

    created = @status_parser.created_at
    return if created.present? && edited == created

    edited
  end

  def process_expiry_params
    expiry = @object['expiry']&.to_time

    if expiry.nil?
      @params
    elsif expiry <= Time.now.utc + PostStatusService::MIN_EXPIRE_OFFSET
      @params.merge!({
        expired_at: @object['expiry']
      })
    else
      @params.merge!({
        expires_at: @object['expiry'],
        expires_action: :mark,
      })
    end
  end

  def attach_tags(status)
    @tags.each do |tag|
      status.tags << tag
      tag.use!(@account, status: status, at_time: status.created_at) if status.public_visibility?
    end

    # Update featured tags
    return if @tags.empty? || !status.distributable?

    @account.featured_tags.where(tag_id: @tags.pluck(:id)).find_each do |featured_tag|
      featured_tag.increment(status.created_at)
    end
  end

  def attach_mentions(status)
    @mentions.each do |mention|
      mention.status = status
      mention.save
    end
  end

  def process_link_tags
    return if @object['tag'].nil?

    as_array(@object['tag']).each do |tag|
      if equals_or_includes?(tag['type'], 'Link')
        process_link tag
      end
    end
  end

  def process_link(tag)
    return unless tag['mediaType'] == 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"' && as_array(tag['rel']).include?('https://misskey-hub.net/ns#_misskey_quote') && tag['href'].present?
    
    @object_links << tag['href']
  end

  def process_tags
    return if @object['tag'].nil?

    as_array(@object['tag']).each do |tag|
      if equals_or_includes?(tag['type'], 'Hashtag')
        process_hashtag tag
      elsif equals_or_includes?(tag['type'], 'Mention')
        process_mention tag
      elsif equals_or_includes?(tag['type'], 'Emoji')
        process_emoji tag
      end
    end
  end

  def process_hashtag(tag)
    return if tag['name'].blank?

    Tag.find_or_create_by_names(tag['name']) do |hashtag|
      @tags << hashtag unless @tags.include?(hashtag) || !hashtag.valid?
    end
  rescue ActiveRecord::RecordInvalid
    nil
  end

  def explicit_mentions
    @explicit_mentions ||= explicit_mentions_from_text(@params[:text])
  end

  def explicit_mentions_from_text(text)
    return [] if text.blank?

    text.scan(Account::MENTION_RE).map { |match| match.first }.uniq.filter_map do |match|
      username, domain = match.split('@', 2)

      domain = begin
        if TagManager.instance.local_domain?(domain)
          nil
        else
          TagManager.instance.normalize_domain(domain)
        end
      end

      mentioned_account = Account.find_remote(username, domain)

      if mention_undeliverable?(mentioned_account)
        begin
          mentioned_account = ResolveAccountService.new.call(match)
        rescue Webfinger::Error, HTTP::Error, OpenSSL::SSL::SSLError, Mastodon::UnexpectedResponseError
          mentioned_account = nil
        end
      end

      next match if mention_undeliverable?(mentioned_account) || mentioned_account&.suspended?

      mentioned_account
    end
  end

  def mention_undeliverable?(mentioned_account)
    mentioned_account.nil? || (!mentioned_account.local? && mentioned_account.ostatus?)
  end

  def process_mention(tag)
    return if tag['href'].blank?

    account = account_from_uri(tag['href'])
    account = ActivityPub::FetchRemoteAccountService.new.call(tag['href']) if account.nil?

    return if account.nil?
    return if @quote&.account == account && !explicit_mentions.include?(account)

    @mentions << Mention.new(account: account, silent: false)
  end

  def process_emoji(tag)
    return if skip_download?
    return if tag['name'].blank? || tag['icon'].blank? || tag['icon']['url'].blank?

    shortcode       = tag['name'].delete(':')
    image_url       = tag['icon']['url']
    uri             = tag['id']

    emoji = CustomEmoji.find_or_initialize_by(shortcode: shortcode, domain: @account.domain) { |emoji| emoji.uri = uri }

    emoji.org_category     = tag['category']
    emoji.copy_permission  = case tag['copyPermission'] when 'allow', true, '1' then 'allow' when 'deny', false, '0' then 'deny' when 'conditional' then 'conditional' else 'none' end
    emoji.license          = tag['license']
    emoji.misskey_license  = value_or_hash_value(tag['_misskey_license'], 'freeText')
    emoji.alternate_name   = tag.key?('alternate_name') ? tag['alternate_name'] : tag['alternateName']
    emoji.ruby             = tag['ruby']
    emoji.aliases          = as_array(tag['keywords'])
    emoji.copyright_notice = tag['copyrightNotice']
    emoji.credit_text      = tag['creditText']
    emoji.usage_info       = tag['usageInfo']
    emoji.related_links    = as_array(tag.key?('relatedLink') ? tag['relatedLink'] : tag['relatedLinks'])
    emoji.creator          = tag['creator']
    emoji.description      = tag['description']
    emoji.is_based_on      = tag.key?('isBasedOn') ? tag['isBasedOn'] : tag['isBasedOnUrl']
    emoji.sensitive        = !!tag['sensitive']
    emoji.image_remote_url = tag['icon']['url']
    emoji.updated_at       = tag['updated'] if tag['updated']
    emoji.save
  rescue Seahorse::Client::NetworkingError => e
    Rails.logger.warn "Error storing emoji: #{e}"
  end

  def resolve_references(status, mentions, collection)
    references = []
    references = ActivityPub::FetchReferencesService.new.call(status, collection) unless collection.nil?
    ProcessStatusReferenceService.new.call(status, **@options.merge({ mentions: mentions, urls: (references + [quote_uri]).compact.uniq }) )
  end

  def process_attachments
    return [] if @object['attachment'].nil?

    media_attachments = []

    as_array(@object['attachment']).each do |attachment|
      next if attachment['url'].blank? || media_attachments.size >= Setting.attachments_max

      begin
        media_attachment = MediaAttachment.create(
          account:              @account,
          remote_url:           remote_url_from_attachment(attachment),
          thumbnail_remote_url: thumbnail_remote_url_from_attachment(attachment),
          description:          attachment['summary'].presence || attachment['name'].presence,
          focus:                attachment['focalPoint'],
          blurhash:             supported_blurhash?(attachment['blurhash']) ? attachment['blurhash'] : nil,
          thumbhash:            attachment['thumbhash'],
        )
        media_attachments << media_attachment

        next if unsupported_media_type?(attachment['mediaType']) || skip_download?

        media_attachment.download_file!
        media_attachment.download_thumbnail!
        media_attachment.save
      rescue Mastodon::UnexpectedResponseError, HTTP::TimeoutError, HTTP::ConnectionError, OpenSSL::SSL::SSLError
        RedownloadMediaWorker.perform_in(rand(30..600).seconds, media_attachment.id)
      rescue Seahorse::Client::NetworkingError => e
        Rails.logger.warn "Error storing media attachment: #{e}"
      end
    end

    media_attachments
  rescue Addressable::URI::InvalidURIError => e
    Rails.logger.debug "Invalid URL in attachment: #{e}"
    media_attachments
  end

  def remote_url_from_attachment(attachment)
    url = Addressable::URI.parse(attachment['url'])&.normalize&.to_s
    url unless unsupported_uri_scheme?(url)
  rescue Addressable::URI::InvalidURIError
    nil
  end

  def thumbnail_remote_url_from_attachment(attachment)
    url = Addressable::URI.parse(attachment['icon'].is_a?(Hash) ? attachment['icon']['url'] : attachment['icon'])&.normalize&.to_s
    url unless unsupported_uri_scheme?(url)
  rescue Addressable::URI::InvalidURIError
    nil
  end

  def process_poll
    return unless @object['type'] == 'Question' && (@object['anyOf'].is_a?(Array) || @object['oneOf'].is_a?(Array))

    expires_at = begin
      if @object['closed'].is_a?(String)
        @object['closed']
      elsif !@object['closed'].nil? && !@object['closed'].is_a?(FalseClass)
        Time.now.utc
      else
        @object['endTime']
      end
    end

    if @object['anyOf'].is_a?(Array)
      multiple = true
      items    = @object['anyOf']
    else
      multiple = false
      items    = @object['oneOf']
    end

    voters_count = @object['votersCount']

    @account.polls.new(
      multiple: multiple,
      expires_at: expires_at,
      options: items.map { |item| item['name'].presence || item['content'] }.compact,
      cached_tallies: items.map { |item| item.dig('replies', 'totalItems') || 0 },
      voters_count: voters_count
    )
  end

  def poll_vote?
    return false if replied_to_status.nil? || replied_to_status.preloadable_poll.nil? || !replied_to_status.local? || !replied_to_status.preloadable_poll.options.include?(@object['name'])

    poll_vote! unless replied_to_status.preloadable_poll.expired?

    true
  end

  def poll_vote!
    poll = replied_to_status.preloadable_poll
    already_voted = true

    with_redis_lock("vote:#{replied_to_status.poll_id}:#{@account.id}") do
      already_voted = poll.votes.where(account: @account).exists?
      poll.votes.create!(account: @account, choice: poll.options.index(@object['name']), uri: object_uri)
    end

    increment_voters_count! unless already_voted
    ActivityPub::DistributePollUpdateWorker.perform_in(3.minutes, replied_to_status.id) unless replied_to_status.preloadable_poll.hide_totals?
  end

  def resolve_thread(status)
    return unless status.reply? && status.thread.nil? && Request.valid_url?(in_reply_to_uri)

    ThreadResolveWorker.perform_async(status.id, in_reply_to_uri)
  end

  def fetch_replies(status)
    collection = @object['replies']
    return if collection.nil?

    replies = ActivityPub::FetchRepliesService.new.call(status, collection, false)
    return unless replies.nil?

    uri = value_or_id(collection)
    ActivityPub::FetchRepliesWorker.perform_async(status.id, uri) unless uri.nil?
  end

  def conversation_from_context
    atom_uri = @object['conversation']

    conversation = begin
      if atom_uri.present? && OStatus::TagManager.instance.local_id?(atom_uri)
        Conversation.find_by(id: OStatus::TagManager.instance.unique_tag_to_local_id(atom_uri, 'Conversation'))
      elsif atom_uri.present? && @object['context'].present?
        Conversation.find_by(uri: atom_uri)
      elsif atom_uri.present?
        begin
          Conversation.find_or_create_by!(uri: atom_uri)
        rescue ActiveRecord::RecordInvalid, ActiveRecord::RecordNotUnique
          retry
        end
      end
    end

    return conversation if @object['context'].nil?

    uri                  = value_or_id(@object['context'])
    context_conversation = ActivityPub::TagManager.instance.uri_to_resource(uri, Conversation)
    conversation       ||= context_conversation

    return conversation unless uri.start_with?('https://')
    return conversation if conversation&.local?

    # Empty string means a timed-out lookup. A verified document without
    # an inbox uses NULL and must not cause a fetch on each new post.
    if conversation&.uri == uri
      return conversation unless conversation.inbox_url == ''

      if deferrable_context?(uri)
        @deferred_context = uri
        return conversation
      end

      return refresh_pending_conversation(conversation)
    end

    conversation_json = if @object['context'].is_a?(Hash) && !non_matching_uri_hosts?(@account.uri, uri)
                          @object['context']
                        else
                          fetch_conversation_document(uri)
                        end

    return conversation if conversation_json.blank?

    conversation = context_conversation if context_conversation.present?
    conversation ||= Conversation.new
    conversation.uri = uri
    conversation.inbox_url = conversation_json['inbox']
    conversation.save! if conversation.changed?
    conversation
  end

  def fetch_conversation_document(uri)
    fetch_resource(uri, true)
  rescue HTTP::TimeoutError, HTTP::ConnectionError
    raise unless deferrable_context?(uri)

    @deferred_context = uri
    nil
  end

  def refresh_pending_conversation(conversation)
    uri = conversation.uri
    document = fetch_resource(uri, true)
    ActivityPub::FetchConversationInboxWorker.fill_inbox(conversation, uri, document)
    conversation
  end

  def retry_conversation_recovery
    uri = @object['context']
    return unless uri.is_a?(String) && @status.public_visibility? && @status.account_id == @account.id
    return unless deferrable_context?(uri) && @status.conversation&.uri == uri

    schedule_conversation_recovery
  end

  def schedule_conversation_recovery
    conversation = @status.conversation
    return unless conversation.inbox_url == ''

    # Release only our own lease on enqueue failure. The same Create can
    # then repair the missing job without repeating distribution.
    key = "activitypub:context-recovery:#{conversation.id}"
    token = SecureRandom.hex(16)
    return unless redis.set(key, token, nx: true, ex: 300)

    begin
      queued = ActivityPub::FetchConversationInboxWorker.perform_in(1.minute, @status.id, conversation.id)
      raise 'Conversation recovery not queued' unless queued
    rescue StandardError
      redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end", keys: [key], argv: [token])
      raise
    end
  end

  # Keep the supplied remote conversation identity. Returning nil here would
  # create a locally owned conversation when the parent is still missing.
  def deferrable_context?(uri)
    return false unless @options[:delivery] && !dereferenced? && @json['actor'] == @account.uri
    return false unless @object['type'] == 'Note' && @object['attributedTo'] == @account.uri
    return false unless @object['context'] == uri && @object['conversation'] == uri
    return false unless visibility_from_audience_with_correction == :public
    return false if audience_to.include?(uri) || audience_cc.include?(uri) || ActivityPub::TagManager.instance.local_uri?(uri)

    ActivityPub::FetchConversationInboxWorker.same_https_origin?(uri, @account.uri)
  end

  def remote_conversation_stub(uri)
    Conversation.find_or_create_by!(uri: uri) { |row| row.inbox_url = '' }
  rescue ActiveRecord::RecordInvalid, ActiveRecord::RecordNotUnique
    Conversation.find_by(uri: uri) || raise
  end

  def replied_to_status
    return @replied_to_status if defined?(@replied_to_status)

    if in_reply_to_uri.blank?
      @replied_to_status = nil
    else
      @replied_to_status   = status_from_uri(in_reply_to_uri)
      @replied_to_status ||= status_from_uri(@object['inReplyToAtomUri']) if @object['inReplyToAtomUri'].present?
      @replied_to_status
    end
  end

  def in_reply_to_uri
    value_or_id(@object['inReplyTo'])
  end

  def content
    return @content if defined?(@content)

    @content =
      if @object['content'].present?
        @object['content']
      elsif content_language_map? && @object['contentMap'].values.first.present?
        @object['contentMap'].values.first
      elsif @object['source'].is_a?(Hash) && @object.dig('source', 'content').present?
        if %w(text/markdown text/x.misskeymarkdown).include?(@object.dig('source', 'mediaType'))
          markdown.render(@object.dig('source', 'content') % { domain: Rails.configuration.x.local_domain })
        else
          ''
        end
      else
        ''
      end

    if quote.nil? && md = @content.match(/QT:\s*\[<a href=\"([^\"]+).*?\]/)
      @quote = quote_from_url(md[1])
      @content.sub!(/QT:\s*\[.*?\]/, '<span class="quote-inline"><br/>\0</span>') if @quote.present?
    end

    @content
  end

  def text_from_content
    return Formatter.instance.linkify([[text_from_name, text_from_summary.presence].compact.join("\n\n"), object_url || object_uri].join(' ')) if converted_object_type?

    if quote.present? && (@object_links.present? || @object['quoteUri'].blank? && @object['_misskey_quote'].present?)
      Formatter.instance.remove_compatible_object_link(content)
    else
      content
    end
  end

  def add_compatible_content(html)
    attachment_count = as_array(@object['attachment']).count

    return html unless !html.include?('original-media-link') && attachment_count > Setting.attachments_max

    Formatter.instance.add_original_link(html, object_url || object_uri, I18n.t('statuses.attached.description', attached: attachment_count))
  end

  def text_from_summary
    if @object['summary'].present?
      @object['summary']
    elsif summary_language_map?
      @object['summaryMap'].values.first
    end
  end

  def text_from_name
    if @object['name'].present?
      @object['name']
    elsif name_language_map?
      @object['nameMap'].values.first
    end
  end

  def detected_language
    if content_language_map?
      @object['contentMap'].keys.first
    elsif name_language_map?
      @object['nameMap'].keys.first
    elsif summary_language_map?
      @object['summaryMap'].keys.first
    elsif supported_object_type?
      LanguageDetector.instance.detect(text_from_content, @account)
    end
  end

  def object_url
    return if @object['url'].blank?

    url = url_to_href(@object['url'], 'text/html')
    url unless unsupported_uri_scheme?(url)
  end

  def summary_language_map?
    @object['summaryMap'].is_a?(Hash) && !@object['summaryMap'].empty?
  end

  def content_language_map?
    @object['contentMap'].is_a?(Hash) && !@object['contentMap'].empty?
  end

  def name_language_map?
    @object['nameMap'].is_a?(Hash) && !@object['nameMap'].empty?
  end

  def unsupported_media_type?(mime_type)
    mime_type.present? && !MediaAttachment.supported_mime_types.include?(mime_type)
  end

  def supported_blurhash?(blurhash)
    components = blurhash.blank? || !blurhash_valid_chars?(blurhash) ? nil : Blurhash.components(blurhash)
    components.present? && components.none? { |comp| comp > 5 }
  end

  def blurhash_valid_chars?(blurhash)
    /^[\w#$%*+-.:;=?@\[\]^{|}~]+$/.match?(blurhash)
  end

  def skip_download?
    return @skip_download if defined?(@skip_download)

    @skip_download ||= DomainBlock.reject_media?(@account.domain)
  end

  def reply_to_local?
    !replied_to_status.nil? && replied_to_status.account.local?
  end

  def related_to_local_activity?
    fetch? || followed_by_local_accounts? || requested_through_relay? ||
      responds_to_followed_account? || addresses_local_accounts?
  end

  def responds_to_followed_account?
    !replied_to_status.nil? && (replied_to_status.account.local? || replied_to_status.account.passive_relationships.exists?)
  end

  def addresses_local_accounts?
    return true if @options[:delivered_to_account_id]

    local_usernames = (audience_to + audience_cc).uniq.select { |uri| ActivityPub::TagManager.instance.local_uri?(uri) }.map { |uri| ActivityPub::TagManager.instance.uri_to_local_id(uri, :username) }

    return false if local_usernames.empty?

    Account.local.where(username: local_usernames).exists?
  end

  def tombstone_exists?
    Tombstone.exists?(uri: object_uri)
  end

  def forward_for_conversation
    return unless audience_to.include?(value_or_id(@object['context'])) && @json['signature'].present? && @status.conversation.local?

    ActivityPub::ForwardDistributionWorker.perform_async(@status.conversation_id, Oj.dump(@json))
  end

  def forward_for_reply
    return unless @status.distributable? && @json['signature'].present? && reply_to_local?

    ActivityPub::RawDistributionWorker.perform_async(Oj.dump(@json), replied_to_status.account_id, [@account.preferred_inbox_url])
  end

  def expire_queue_action
    @status.status_expire.queue_action if expires_soon?
  end

  def expires_soon?
    expires_at = @status&.status_expire&.expires_at
    expires_at.present? && expires_at <= Time.now.utc + PostStatusService::MIN_SCHEDULE_OFFSET
  end

  def distribute_group(status)
    return unless @options[:delivery]

    ActivityPub::GroupDistributionWorker.perform_async(status.id) if Account.local.groups.where(id: @status.mentions.active.select(:account_id)).joins(:passive_relationships).exists?
  end

  def increment_voters_count!
    poll = replied_to_status.preloadable_poll

    unless poll.voters_count.nil?
      poll.voters_count = poll.voters_count + 1
      poll.save
    end
  rescue ActiveRecord::StaleObjectError
    poll.reload
    retry
  end

  def quote_uri
    ActivityPub::TagManager.instance.uri_for(quote) if quote
  end

  def quote
    @quote ||= quote_from_url(@object_links&.first || @object['quoteUri'] || @object['_misskey_quote'])
  end

  def quote_from_url(url)
    return nil if url.nil?

    quote = ResolveURLService.new.call(url, depth: @options[:depth] || 1)
    status_from_uri(quote.uri) if quote
  rescue
    nil
  end

  def generator
    return @generator if defined?(@generator)

    @generator = @object.dig('generator', 'name').nil? ? nil : Generator.find_or_create_by!(
      uri: @object.dig('generator', 'id') || '',
      type: @object.dig('generator', 'type')&.capitalize&.to_sym || :Application,
      name: @object.dig('generator', 'name') || '',
      website: @object.dig('generator', 'url') || '',
    )
  rescue
    nil
  end

  def markdown
    @markdown ||= Redcarpet::Markdown.new(Redcarpet::Render::HTML, escape_html: true, no_images: true)
  end
end
