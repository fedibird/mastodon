# frozen_string_literal: true

module WebUiDomains
  # Both the HTTP middleware and background Push jobs use the boot snapshot.
  class Gate
    def self.current
      Rails.configuration.x.web_ui_domains.strict_mode_enabled? ? opened : closed
    end

    def self.opened
      @opened ||= new(true).freeze
    end
    private_class_method :opened

    def self.closed
      @closed ||= new(false).freeze
    end

    def self.open_for_test
      opened
    end

    def initialize(enabled)
      @enabled = enabled
    end

    def enabled?
      @enabled
    end
  end
end
