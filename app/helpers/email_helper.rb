# frozen_string_literal: true

module EmailHelper
  def self.included(base)
    base.extend(self)
  end

  def email_to_canonical_email(str)
    username, domain = canonical_email_parts(str)
    "#{username}@#{normalized_email_domain(domain)}"
  end

  def email_to_canonical_email_hash(str)
    Digest::SHA2.new(256).hexdigest(email_to_canonical_email(str))
  end

  # Old blocks only contain digests. Preserve lookups of the original
  # spelling and the common Unicode / ASCII forms without rewriting rows.
  def matching_email_hashes(str)
    username, domain = canonical_email_parts(str)
    normalized = normalized_email_domain(domain)
    domains = [domain, normalized]
    if normalized.present?
      unicode = unicode_email_domain(normalized)
      domains << unicode if normalized_email_domain(unicode) == normalized
      domains += domains.uniq.reject { |name| name.end_with?('.') }.map { |name| "#{name}." }
    end
    domains.uniq.map { |name| Digest::SHA2.new(256).hexdigest("#{username}@#{name}") }
  end

  private

  def canonical_email_parts(str)
    username, domain = str.downcase.split('@', 2)
    [username.to_s.delete('.').split('+', 2).first, domain]
  end

  def normalized_email_domain(domain)
    return domain if domain.blank?

    Addressable::URI.new(host: domain).normalized_host.presence || domain
  rescue Addressable::URI::InvalidURIError, IDN::Idna::IdnaError, ArgumentError
    domain
  end

  def unicode_email_domain(domain)
    Addressable::IDNA.to_unicode(domain)
  rescue IDN::Idna::IdnaError, ArgumentError
    domain
  end
end
