# frozen_string_literal: true

require_relative 'manifest'

module Vite
  # Development can reload its build. Production pins one verified release.
  module PackHelper
    def javascript_pack_tag(name, **options)
      return if name == 'common'

      asset = vite_manifest.entry(name, '.js')
      # Module scripts defer by default. Keep the locale before page scripts,
      # including the admin pack that Webpacker previously loaded async.
      javascript_include_tag(asset.path, **options.except(:async, :defer), **vite_options(asset), type: 'module')
    end

    def stylesheet_pack_tag(name, **options)
      assets = name == 'common' ? vite_manifest.common_styles : [vite_manifest.entry(name, '.css')]
      safe_join(assets.map { |asset| stylesheet_link_tag(asset.path, **options, **vite_options(asset)) }, "\n")
    end

    def preload_pack_asset(name, **options)
      asset = vite_manifest.feature(name)
      tag.link(**options, rel: 'modulepreload', href: path_to_asset(asset.path, skip_pipeline: true), integrity: asset.integrity, crossorigin: 'anonymous')
    end

    def asset_pack_path(name, **options)
      path_to_asset(vite_manifest.image(name).path, **options, skip_pipeline: true)
    end

    def image_pack_tag(name, **options)
      image_tag(asset_pack_path(name), **options, skip_pipeline: true)
    end

    private

    def vite_manifest
      Rails.configuration.x.vite_build.manifest
    end

    def vite_options(asset)
      { skip_pipeline: true, preload_links_header: false, crossorigin: 'anonymous', integrity: asset.integrity }
    end
  end
end
