# frozen_string_literal: true

module AnonymousTimelineCaching
  private

  def first_page_query?
    ['', 'limit=20', 'limit=40'].include?(request.query_string)
  end

  def anonymous_page_request?
    return false unless request.get? && !request.head?
    return false if %w(HTTP_AUTHORIZATION HTTP_COOKIE HTTP_SIGNATURE HTTP_SIGNATURE_INPUT HTTP_TRANSFER_ENCODING).any? { |name| request.get_header(name).present? }
    return false unless request.content_length.zero? && request.request_parameters.empty?

    !(request.authorization.present? || whitelist_mode? || doorkeeper_token || user_signed_in? || current_user || current_account || compact?)
  end

  def render_timeline_page(cache, event, preload_emojis: false, skip_empty: false)
    page = cache&.read
    if cache
      ProfileCacheMetrics.counts&.record(:page, page.present?)
      ActiveSupport::Notifications.instrument(event, hit: page.present?)
    end

    if page
      @page_ids = page.fetch(:ids)
      render body: page.fetch(:body), content_type: 'application/json'
      return
    end

    @statuses = load_statuses
    @page_ids = @statuses.map(&:id)
    return render_statuses if skip_empty && @statuses.empty?

    TimelineLinkLookups.for_page(@statuses, authenticated: current_user.present?, preload_emojis: preload_emojis) do
      cache&.prepare(@statuses)
      render_statuses
    end

    cache&.write(response.body) if response.status == 200
  end
end
