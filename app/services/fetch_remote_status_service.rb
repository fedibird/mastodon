# frozen_string_literal: true

class FetchRemoteStatusService < BaseService
  def call(url, prefetched_body = nil, raise_on_temporary_error: false, **options)
    options[:raise_on_temporary_error] = true if raise_on_temporary_error

    if prefetched_body.nil?
      resource_url, resource_options = FetchResourceService.new.call(url, raise_on_temporary_error: raise_on_temporary_error)
    else
      resource_url     = url
      resource_options = { prefetched_body: prefetched_body }
    end

    ActivityPub::FetchRemoteStatusService.new.call(resource_url, **options.merge(resource_options)) unless resource_url.nil?
  end
end
