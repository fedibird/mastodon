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

    return if performed?

    target = full_asset_url(@media_attachment.file.url(version))
    assets = WebUiDomains::Middleware.assets(request)
    return redirect_to(target) unless assets

    destination = assets.project(target)
    return not_found unless destination

    redirect_to destination, allow_other_host: true
  end

  private

  def redownload!
    unless download_remote_file
      no_store
      return head :not_found
    end

    @media_attachment.created_at = Time.now.utc
    @media_attachment.save!
  end

  # Inside the per-attachment lock, after authorization and the local file check.
  # All variants share a download. Never cache a failed response at the edge.
  def download_remote_file
    key = "media_proxy:retry:#{@media_attachment.cache_key_with_version}"
    return false if Rails.cache.read(key)

    @media_attachment.download_file!
    true
  rescue HTTP::TimeoutError, HTTP::ConnectionError, OpenSSL::SSL::SSLError => e
    Rails.logger.info("MediaProxy remote download failed (#{e.class})")
    Rails.cache.write(key, true, expires_in: 30.seconds)
    false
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
