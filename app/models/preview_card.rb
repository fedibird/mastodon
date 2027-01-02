# frozen_string_literal: true
# == Schema Information
#
# Table name: preview_cards
#
#  id                           :bigint(8)        not null, primary key
#  url                          :string           default(""), not null
#  title                        :string           default(""), not null
#  description                  :string           default(""), not null
#  image_file_name              :string
#  image_content_type           :string
#  image_file_size              :bigint(8)
#  image_updated_at             :datetime
#  type                         :integer          default("link"), not null
#  html                         :text             default(""), not null
#  author_name                  :string           default(""), not null
#  author_url                   :string           default(""), not null
#  provider_name                :string           default(""), not null
#  provider_url                 :string           default(""), not null
#  width                        :integer          default(0), not null
#  height                       :integer          default(0), not null
#  created_at                   :datetime         not null
#  updated_at                   :datetime         not null
#  embed_url                    :string           default(""), not null
#  image_storage_schema_version :integer
#  blurhash                     :string
#  thumbhash                    :string
#  redirected_url               :string
#

class PreviewCard < ApplicationRecord
  include Attachmentable
  include PreviewCardTrendReview

  IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].freeze
  LIMIT = 2.megabytes

  BLURHASH_OPTIONS = {
    x_comp: 4,
    y_comp: 4,
  }.freeze

  GLOBAL_CONVERT_OPTIONS = {
    all: '+profile "!icc,*" +set modify-date +set create-date -define webp:use-sharp-yuv=1 -define webp:emulate-jpeg-size=true -quality 90',
  }.freeze

  IMAGE_STYLES = {
    original: {
      format: 'webp',
      content_type: 'image/webp',
      animated: false,
      pixels: 230_400, # 640x360px
      file_geometry_parser: FastGeometryParser,
      processors: [:lazy_thumbnail],
    }.freeze,

    tiny: {
      format: 'webp',
      content_type: 'image/webp',
      pixels: 25_680, # 214x120px
      file_geometry_parser: FastGeometryParser,
      processors: [:lazy_thumbnail, :blurhash_transcoder, :thumbhash_transcoder],
      blurhash: BLURHASH_OPTIONS,
    }.freeze,
  }

  self.inheritance_column = false

  update_index('statuses') { statuses }

  enum :type, [:link, :photo, :video, :rich]
  enum :link_type, { unknown: 0, article: 1 }, prefix: :link

  has_and_belongs_to_many :statuses
  has_one :trend, class_name: 'PreviewCardTrend', inverse_of: :preview_card, dependent: :destroy

  has_attached_file :image, styles: IMAGE_STYLES, convert_options: GLOBAL_CONVERT_OPTIONS
  validates :url, presence: true, uniqueness: true
  validates_attachment_content_type :image, content_type: IMAGE_MIME_TYPES
  validates_attachment_size :image, less_than: LIMIT
  # Delay remote image assignment until the candidate card is ready to save.
  # The image is optional and might fail before Paperclip finishes assigning it.
  attr_accessor :image_remote_url

  scope :cached, -> { where.not(image_file_name: [nil, '']) }

  before_save :extract_dimensions, if: :link?

  def appropriate_for_trends?
    link? && link_article? && title.present? && description.present? && image.present? && provider_name.present?
  end

  def domain
    Addressable::URI.parse(url).normalized_host
  end

  def provider
    return @provider if defined?(@provider)

    @provider = PreviewCardProvider.matching_domain(domain)
  end

  def self.assign_providers!(cards)
    cards = Array(cards)
    return if cards.empty?

    suffixes = cards.flat_map { |card| domain_suffixes(card.domain) }.uniq
    by_domain = PreviewCardProvider.where(domain: suffixes).index_by(&:domain)

    cards.each do |card|
      card.provider = domain_suffixes(card.domain).filter_map { |domain| by_domain[domain] }.max_by { |provider| provider.domain.length }
    end
  end

  def self.domain_suffixes(domain)
    parts = domain.to_s.split('.')
    parts.each_index.map { |index| parts[index..-1].join('.') }
  end
  private_class_method :domain_suffixes

  attr_writer :provider

  def trendable?
    if attributes['trendable'].nil?
      provider&.trendable?
    else
      attributes['trendable']
    end
  end

  def requires_review?
    attributes['trendable'].nil? && (provider.nil? || provider.requires_review?)
  end

  def requires_review_notification?
    attributes['trendable'].nil? && (provider.nil? || provider.requires_review_notification?)
  end

  def decaying?
    max_score_at && max_score_at >= Trends.links.options[:max_score_cooldown].ago && max_score_at < 1.day.ago
  end

  def history
    @history ||= Trends::History.new('links', id)
  end

  def local?
    false
  end

  def missing_image?
    width.present? && height.present? && image_file_name.blank?
  end

  # Return the saved record: a successful image refresh uses an independent
  # instance so failure cannot queue deletion of the previous shared image.
  def save_with_optional_image!
    candidate = image_candidate if image_remote_url.present?
    return candidate if candidate

    if persisted? && image_file_name_in_database.present? && image.queued_for_write[:original].nil?
      self.image_description = image_description_in_database if image_remote_url.present?
      restore_link_dimensions if link? && (image_remote_url.present? || will_save_change_to_type?)
    end

    save!
    self
  end

  private

  def restore_link_dimensions
    if type_in_database == 'link' && width_in_database.positive? && height_in_database.positive?
      self.width = width_in_database
      self.height = height_in_database
      return
    end

    # An embed's dimensions describe the player, not its stored thumbnail.
    # Probe only our retained original, without invoking an external decoder.
    self.width = self.height = 0
    Dir.mktmpdir('preview-card') do |dir|
      path = File.join(dir, 'original')
      next if image.copy_to_local_file(:original, path) == false

      w, h = FastImage.size(path)
      next unless w&.positive? && h&.positive?

      self.width = w
      self.height = h
    end
  rescue StandardError => e
    # A missing object or unavailable storage must not prevent a text update.
    Rails.logger.debug { "Error reading retained preview image: #{e.class}" }
  end

  def image_candidate
    candidate = persisted? ? self.class.find(id) : dup
    candidate.assign_attributes(changes.transform_values(&:last)) if persisted?

    return unless candidate.prepare_preview_image(image_remote_url)

    candidate.save!
    saved = true
    candidate
  ensure
    unless saved
      candidate&.image&.queued_for_write&.values&.uniq&.each do |file|
        file.close(true) unless file.closed?
      rescue IOError, Errno::ENOENT
        nil
      end
    end
  end

  protected

  def prepare_preview_image(url)
    PreviewCardImageGuard.with_deadline { download_preview_image!(url) }
    image.queued_for_write.keys.sort == %i(original tiny) && valid?
  rescue HTTP::Error, OpenSSL::SSL::SSLError, Addressable::URI::InvalidURIError, Mastodon::UnexpectedResponseError,
         Mastodon::HostValidationError, Mastodon::LengthValidationError, Mastodon::DimensionsValidationError,
         Mastodon::StreamValidationError, Paperclip::Error, Terrapin::CommandLineError, RangeError, Zlib::Error => e
    Rails.logger.debug { "Error processing optional preview image: #{e.class}" }
    false
  end

  private

  def download_preview_image!(url)
    parsed_url = Addressable::URI.parse(url).normalize
    return unless %w(http https).include?(parsed_url.scheme) && parsed_url.host.present?

    Request.new(:get, url).perform do |response|
      raise Mastodon::UnexpectedResponseError, response unless (200...300).cover?(response.code)

      self.image = ResponseWithLimit.new(response, LIMIT, allowed_image_types: IMAGE_MIME_TYPES)
    end
  end

  private

  def extract_dimensions
    file = image.queued_for_write[:original]

    return if file.nil?

    width, height = FastImage.size(file.path)

    return nil if width.nil?

    self.width  = width
    self.height = height
  end
end
