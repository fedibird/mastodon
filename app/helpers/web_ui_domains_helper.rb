# frozen_string_literal: true

module WebUiDomainsHelper
  def web_ui_context
    WebUiDomains::Middleware.strict_context(request)
  end

  def web_ui_assets
    WebUiDomains::Middleware.assets(request) if respond_to?(:request)
  end

  def web_ui_asset(value, external: false)
    assets = web_ui_assets
    assets ? assets.project(value, external: external) : value
  end

  def image_tag(source, options = {})
    assets = web_ui_assets
    return super unless assets && source.is_a?(String)

    return super if source.match?(%r{\A[a-zA-Z0-9_/-][a-zA-Z0-9_./-]*\z}) && !source.start_with?('/')

    resource = assets.project(source)
    return unless resource

    attributes = options.dup
    %w(data-original data-static).each do |key|
      attributes[key] = assets.project(attributes[key]) if attributes.key?(key)
    end
    super(resource, attributes)
  end

  def compute_asset_host(source = '', options = {})
    assets = web_ui_assets
    return super unless assets

    assets.cdn if options[:host].blank?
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
