# frozen_string_literal: true

require 'rails_helper'
require_relative '../../../lib/vite/manifest'

describe Vite::Manifest do
  def asset(file, **attributes)
    { file: "assets/#{file}", integrity: "sha256-#{Digest::SHA256.base64digest(file)}" }.merge(attributes)
  end

  let(:chunks) do
    {
      'app' => asset('app.js', name: 'application', isEntry: true, imports: %w(a b), dynamicImports: ['lazy'], css: ['assets/last.css']),
      'a' => asset('a.js', imports: ['shared'], css: ['assets/first.css']),
      'b' => asset('b.js', imports: ['shared'], css: ['assets/first.css']),
      'shared' => asset('shared.js', imports: ['a'], css: ['assets/base.css']),
      'lazy' => asset('lazy.js', css: ['assets/lazy.css']),
      'style1' => asset('base.css'),
      'style2' => asset('first.css'),
      'style3' => asset('last.css'),
      'style4' => asset('lazy.css'),
    }
  end

  def read_manifest
    Tempfile.create('vite-manifest') do |file|
      file.write(JSON.generate(chunks))
      file.flush
      described_class.new(file.path)
    end
  end

  it 'orders static CSS dependency-first, visiting cycles and shared files once and skipping lazy CSS' do
    expect(read_manifest.common_styles.map(&:path)).to eq %w(/vite/assets/base.css /vite/assets/first.css /vite/assets/last.css)
  end

  it 'fails when the requested entry has the wrong type' do
    expect { read_manifest.entry('application', '.css') }.to raise_error(KeyError)
  end

  it 'rejects ambiguous entry names' do
    chunks['another'] = asset('other.js', name: 'application', isEntry: true)
    expect { read_manifest }.to raise_error(ArgumentError, /Duplicate/)
  end

  it 'fails on an unlisted stylesheet' do
    chunks.delete('style1')
    expect { read_manifest }.to raise_error(KeyError, /base.css/)
  end

  it 'fails on missing static imports' do
    chunks.delete('shared')
    expect { read_manifest }.to raise_error(KeyError, /shared/)
  end

  it 'rejects paths outside the asset directory' do
    chunks['app'][:file] = 'assets/../other.js'
    expect { read_manifest }.to raise_error(ArgumentError, /Invalid Vite file/)
  end

  it 'rejects malformed integrity metadata' do
    chunks['app'][:integrity] = 'sha256-short'
    expect { read_manifest }.to raise_error(ArgumentError, /SHA-256/)
  end

  it 'does not treat a static module as a feature preload' do
    chunks['app/javascript/mastodon/features/home/index.js'] = asset('home.js')
    expect { read_manifest.feature('features/home.js') }.to raise_error(KeyError, /dynamic feature/)
  end
end
