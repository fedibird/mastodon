# frozen_string_literal: true

module WebUiDomainsHelper
  def web_ui_context
    WebUiDomains::Middleware.strict_context(request)
  end

  def web_ui_metadata_url(url)
    context = web_ui_context
    context ? context.metadata_url(url) : url
  end

  def opengraph(property, content)
    content = web_ui_metadata_url(content) if property == 'og:url'

    tag(:meta, content: content, property: property)
  end
end
