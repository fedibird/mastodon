# frozen_string_literal: true

require 'digest'
require 'json'
require 'set'

module Vite
  class Manifest
    Asset = Data.define(:path, :integrity)

    attr_reader :common_styles

    def initialize(path, expected_sha256: nil)
      bytes = File.binread(path)
      raise ArgumentError, 'Vite manifest SHA-256 mismatch' if expected_sha256 && Digest::SHA256.hexdigest(bytes) != expected_sha256

      @chunks = JSON.parse(bytes, freeze: true)
      @files = {}
      @entries = {}

      @chunks.each do |key, chunk|
        file = chunk.fetch('file')
        digest = chunk.fetch('integrity')
        raise ArgumentError, "Invalid Vite file: #{file}" unless %r{\Aassets/[\w.-]+\z}.match?(file)
        raise ArgumentError, "Missing SHA-256 for #{file}" unless /\Asha256-[A-Za-z0-9+\/]{43}=\z/.match?(digest)

        @files[file] = Asset.new(File.join('/vite', file).freeze, digest)
        next unless chunk['isEntry']

        name = chunk.fetch('name')
        raise ArgumentError, "Duplicate Vite entry: #{name}" if @entries.key?(name)

        @entries[name] = key
      end

      # The existing layouts link common.css before the theme, including
      # pages such as error that do not import the application module.
      @common_styles = styles_for('application').freeze
    end

    def file?(file)
      @files.key?(file)
    end

    def entry(name, extension)
      asset_for(@entries.fetch(name), extension)
    end

    def image(name)
      file = name.delete_prefix('media/images/')
      asset_for("app/javascript/images/#{file}", File.extname(file))
    end

    def feature(name)
      key = "app/javascript/mastodon/#{name.delete_suffix('.js')}/index.js"
      raise KeyError, "Not a dynamic feature: #{name}" unless @chunks.fetch(key)['isDynamicEntry']

      asset_for(key, '.js')
    end

    def styles_for(name)
      files = Set.new
      visit(@entries.fetch(name), Set.new, files)
      files.map { |file| @files.fetch(file) }
    end

    private

    def visit(key, visited, files)
      return unless visited.add?(key)

      chunk = @chunks.fetch(key)
      chunk.fetch('imports', []).each { |child| visit(child, visited, files) }
      files.merge(chunk.fetch('css', []))
    end

    def asset_for(key, extension)
      file = @chunks.fetch(key).fetch('file')
      raise KeyError, "Expected #{extension} for #{key}" unless File.extname(file) == extension

      @files.fetch(file)
    end
  end
end
