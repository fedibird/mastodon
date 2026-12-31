# frozen_string_literal: true

class Api::V2::InstancesController < Api::V1::InstancesController
  def show
    cache_even_if_authenticated!

    # Retained and active Web processes can share Rails.cache during a rollout.
    instance = InstancePresenter.new
    key = "#{controller_path}/#{action_name}:#{instance.version}:#{instance.source_url}"

    render_with_cache key: key, json: instance, serializer: REST::InstanceSerializer, root: 'instance'
  end
end
