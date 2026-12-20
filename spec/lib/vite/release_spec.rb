# frozen_string_literal: true

require 'rails_helper'
require_relative '../../../lib/vite/release'

module ViteReleaseFixtures
  def asset(name, extension = 'js', **attributes)
    { file: "assets/#{name}-abcdefgh.#{extension}", integrity: "sha256-#{Digest::SHA256.base64digest(name)}" }.merge(attributes)
  end

  def build_chunks
    scripts = (described_class::SCRIPTS + %w(locale_ja locale_en)).to_h { |name| [name, asset(name, name: name, isEntry: true)] }
    scripts['application'][:css] = ['assets/shared-abcdefgh.css']
    scripts['shared'] = asset('shared', 'css')
    %w(default mailer).each { |name| scripts[name] = asset(name, 'css', name: name, isEntry: true) }
    described_class::PRELOADS.each do |name|
      scripts["app/javascript/mastodon/features/#{name}/index.js"] = asset(name, isDynamicEntry: true)
    end
    %w(logo.svg mailer/logo_full.png mailer/logo_transparent.png).each do |path|
      scripts["app/javascript/images/#{path}"] = asset(File.basename(path, '.*'), File.extname(path).delete_prefix('.'))
    end
    scripts
  end

  def with_store(example)
    Dir.mktmpdir do |dir|
      @root = Pathname.new(dir).join('manifests')
      @root.mkdir
      @css = @root.parent.join('public/vite/assets/mailer-abcdefgh.css')
      @css.dirname.mkpath
      @css.binwrite('mailer')
      example.run
    end
  end

  def stage
    bytes = JSON.generate(chunks)
    path = @root.join("#{Digest::SHA256.hexdigest(bytes)}.json")
    path.binwrite(bytes)
    path
  end

  def release(path)
    described_class.new(path, locales: %i(en ja), themes: ['default'], asset_host: 'https://cdn.example.test/prefix')
  end
end

describe Vite::Release do
  include ViteReleaseFixtures

  let(:chunks) { build_chunks }

  around { |example| with_store(example) }

  it 'pins each process to its own manifest through upgrades and rollbacks' do
    first = stage
    old = release(first)
    chunks['application'][:file] = 'assets/application-ijklmnop.js'
    second = stage
    current = release(second)
    rollback = release(first)
    first.unlink
    second.unlink

    expect(old.manifest.entry('application', '.js').path).to eq '/vite/assets/application-abcdefgh.js'
    expect(current.manifest.entry('application', '.js').path).to eq '/vite/assets/application-ijklmnop.js'
    expect(rollback.manifest.entry('application', '.js')).to eq old.manifest.entry('application', '.js')
  end

  it 'rejects blank, relative and mutable manifest names' do
    ['', stage.basename, @root.join('current.json')].each do |path|
      expect { release(path) }.to raise_error(ArgumentError, /absolute Vite manifest/)
    end
  end

  it 'fails on missing and symlinked manifests' do
    path = stage
    path.rename(@root.join('other.json'))
    expect { release(path) }.to raise_error(Errno::ENOENT)
    path.make_symlink(@root.join('other.json'))
    expect { release(path) }.to raise_error(ArgumentError, /regular Vite manifest file/)
  end

  it 'checks the exact bytes before parsing' do
    path = stage
    path.binwrite('{}')
    expect { release(path) }.to raise_error(ArgumentError, /SHA-256 mismatch/)
  end

  it 'checks required scripts, translations, themes, preloads and mail assets at boot' do
    %w(admin locale_ja default mailer app/javascript/mastodon/features/compose/index.js app/javascript/images/mailer/logo_full.png).each do |key|
      saved = chunks.delete(key)
      expect { release(stage) }.to raise_error(KeyError, /#{Regexp.escape(key)}/)
      chunks[key] = saved
    end
  end
end

describe Vite::Release, 'mail styles' do
  include ViteReleaseFixtures

  let(:chunks) { build_chunks }

  around { |example| with_store(example) }

  it 'keeps verified mail CSS in memory and resolves relative fonts against the release URL' do
    css = 'body { src: url(./a.woff), url("./b.svg#font") }'
    @css.binwrite(css)
    chunks['mailer'][:integrity] = "sha256-#{Digest::SHA256.base64digest(css)}"
    loader = release(stage).mailer_stylesheet
    @css.unlink

    path = '/vite/assets/mailer-abcdefgh.css'
    host = 'https://cdn.example.test/prefix'
    expect(loader.load(path)).to eq css.gsub('./', "#{host}/vite/assets/")
    expect(loader.load(host + path)).to eq loader.load(path)
    expect(loader.load('/vite/assets/other.css')).to be_nil
    expect(loader.load("https://other.example.test#{path}")).to be_nil
  end

  it 'fails at boot for corrupt, missing or symlinked mail CSS' do
    path = stage
    @css.binwrite('changed')
    expect { release(path) }.to raise_error(ArgumentError, /stylesheet SHA-256 mismatch/)
    @css.unlink
    expect { release(path) }.to raise_error(Errno::ENOENT)
    @css.make_symlink(path)
    expect { release(path) }.to raise_error(ArgumentError, /regular Vite mailer stylesheet/)
  end
end
