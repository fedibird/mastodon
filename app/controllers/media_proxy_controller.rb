# frozen_string_literal: true

class MediaProxyController < ApplicationController
  include RoutingHelper
  include Authorization
  include Redisable
  include Lockable

  # Blank is the legacy /media_proxy/:id URL and means :original.
  VALID_VARIANTS = %w(original small tiny).freeze

  skip_before_action :store_current_location
  skip_before_action :require_functional!

  before_action :authenticate_user!, if: :whitelist_mode?

  rescue_from ActiveRecord::RecordInvalid, with: :not_found
  rescue_from Mastodon::UnexpectedResponseError, with: :not_found
  rescue_from Mastodon::NotPermittedError, with: :not_found
  rescue_from HTTP::TimeoutError, HTTP::ConnectionError, OpenSSL::SSL::SSLError, with: :internal_server_error

  def show
    return not_found unless valid_variant?

    with_redis_lock("media_download:#{params[:id]}") do
      @media_attachment = MediaAttachment.remote.attached.find(params[:id])
      authorize @media_attachment.status, :show?
      if !reject_media?
        if @media_attachment.needs_redownload? || !@media_attachment.file_exists?
          redownload!
        elsif @media_attachment.needs_reprocess?(version)
          reprocess!
        end
      end
    end

    target = full_asset_url(@media_attachment.file.url(version))
    assets = WebUiDomains::Middleware.assets(request)
    return redirect_to(target) unless assets

    destination = assets.project(target)
    return not_found unless destination

    redirect_to destination, allow_other_host: true
  end

  private

  def redownload!
    @media_attachment.download_file!
    @media_attachment.created_at = Time.now.utc
    @media_attachment.save!
  end

  def reprocess!
    @media_attachment.file.reprocess!(version)
    @media_attachment.created_at = Time.now.utc
    @media_attachment.save!
  end

  def valid_variant?
    params[:any].blank? || VALID_VARIANTS.include?(params[:any])
  end

  def version
    case params[:any]
    when 'small'
      :small
    when 'tiny'
      :tiny
    else
      :original
    end
  end

  def reject_media?
    DomainBlock.reject_media?(@media_attachment.account.domain)
  end
end
