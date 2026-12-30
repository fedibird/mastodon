# frozen_string_literal: true

class ActivityPub::Parser::StatusParser
  include JsonLdHelper

  # @param [Hash] json
  # @param [Hash] magic_values
  # @option magic_values [String] :followers_collection
  def initialize(json, magic_values = {})
    @json         = json
    @magic_values = magic_values
    # Create passes the dereferenced object. The activity JSON can still
    # hold the original URI string in "object".
    @object       = magic_values[:object] || json['object'] || json
  end

  def uri
    id = @object['id']

    if id&.start_with?('bear:')
      Addressable::URI.parse(id).query_values['u']
    else
      id
    end
  rescue Addressable::URI::InvalidURIError
    id
  end

  def url
    url_to_href(@object['url'], 'text/html') if @object['url'].present?
  end

  def text
    if @object['content'].present?
      @object['content']
    elsif content_language_map?
      @object['contentMap'].values.first
    end
  end

  def spoiler_text
    if @object['summary'].present?
      @object['summary']
    elsif summary_language_map?
      @object['summaryMap'].values.first
    end
  end

  def title
    if @object['name'].present?
      @object['name']
    elsif name_language_map?
      @object['nameMap'].values.first
    end
  end

  def created_at
    bounded_activitypub_datetime(@object['published'])
  end

  def edited_at
    bounded_activitypub_datetime(@object['updated'])
  end

  def reply
    @object['inReplyTo'].present?
  end

  def sensitive
    @object['sensitive']
  end

  def visibility
    if audience_to.any? { |to| ActivityPub::TagManager.instance.public_collection?(to) }
      :public
    elsif audience_cc.any? { |cc| ActivityPub::TagManager.instance.public_collection?(cc) }
      :unlisted
    elsif audience_to.include?(@magic_values[:followers_collection])
      :private
    else
      :direct
    end
  end

  def language
    if content_language_map?
      @object['contentMap'].keys.first
    elsif name_language_map?
      @object['nameMap'].keys.first
    elsif summary_language_map?
      @object['summaryMap'].keys.first
    end
  end

  private

  def audience_to
    as_array(@object['to'] || @json['to']).map { |x| value_or_id(x) }
  end

  def audience_cc
    as_array(@object['cc'] || @json['cc']).map { |x| value_or_id(x) }
  end

  # ISO 8601 years are 0000..9999. A value that only fits before UTC
  # conversion, or that is not a dateTime string, is absent rather than stored.
  def bounded_activitypub_datetime(value)
    return unless value.is_a?(String)
    return unless value.match?(/\A[+-]?\d{4,}-\d{2}-\d{2}(?:[T\s]|\z)/)

    datetime = parse_activitypub_datetime(value)
    return if datetime.blank?

    utc = datetime.utc
    datetime if (0..9999).cover?(datetime.year) && (0..9999).cover?(utc.year)
  rescue ArgumentError, TypeError, RangeError
    nil
  end

  # DateTime#to_datetime follows the Julian cutover and rejects 1582-10-05..14.
  # Those days are real xsd:dateTime values, so parse them on the proleptic
  # Gregorian calendar. Dates the default parser accepts stay on that parser.
  def parse_activitypub_datetime(value)
    value.to_datetime
  rescue Date::Error
    DateTime.parse(value, true, Date::GREGORIAN)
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
end
