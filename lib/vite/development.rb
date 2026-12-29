# frozen_string_literal: true

require 'rack/files'
require_relative 'pack_helper'

module Vite
  module Development
    class BuildUnavailable < StandardError; end

    # Rails can stay running across rebuilds. Never silently serve Webpacker
    # tags or reuse a stale manifest if the next build is missing or invalid.
    class Build
      attr_reader :root

      def initialize(root)
        @root = root
        @path = root.join('.vite/manifest.json')
        @lock = Mutex.new
      end

      def manifest
        @lock.synchronize do
          stat = @path.stat
          version = [stat.ino, stat.mtime, stat.size]
          return @manifest if @version == version

          @manifest = Manifest.new(@path)
          @version = version
          @manifest
        end
      rescue Errno::ENOENT, JSON::ParserError
        raise BuildUnavailable, 'Vite development build unavailable. Run corepack yarn build:vite:development and reload.'
      end
    end

    class Assets
      def initialize(app, build)
        @app = app
        @build = build
        @files = Rack::Files.new(build.root.to_s, 'cache-control' => 'no-store')
      end

      def call(env)
        path = env.fetch('PATH_INFO')
        return @app.call(env) unless path.start_with?('/vite/')
        return [405, { 'allow' => 'GET, HEAD' }, []] unless %w(GET HEAD).include?(env['REQUEST_METHOD'])

        serve(env, path.delete_prefix('/vite/'))
      end

      private

      def serve(env, file)
        return [404, {}, []] unless @build.manifest.file?(file)

        @files.call(env.merge('PATH_INFO' => "/#{file}"))
      rescue BuildUnavailable
        [503, { 'cache-control' => 'no-store', 'retry-after' => '1' }, []]
      end
    end
  end
end
