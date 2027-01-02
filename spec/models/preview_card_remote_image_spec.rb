# frozen_string_literal: true

require 'rails_helper'

RSpec.describe PreviewCard do
  let(:image_url) { 'https://images.example.org/cover.jpg' }
  let(:card_url) { 'https://example.org/article' }

  def fixture(name)
    File.binread(Rails.root.join('spec', 'fixtures', 'files', name))
  end

  def make_card
    described_class.new(url: card_url, title: 'Article', description: 'Text')
  end

  def stub_image(body, url: image_url, type: 'application/octet-stream')
    stub_request(:get, url).to_return(status: 200, body: body, headers: { 'Content-Type' => type, 'Content-Disposition' => 'attachment; filename="cover.mp4"' })
  end

  {
    'JPEG' => 'attachment.jpg',
    'PNG' => 'emojo.png',
    'GIF' => 'mini-static.gif',
    'WebP' => 'attachment.webp',
  }.each do |format, name|
    it "processes #{format} from its bytes despite misleading metadata" do
      stub_image(fixture(name))
      card = make_card
      card.image_remote_url = image_url
      saved = card.save_with_optional_image!
      expect(saved).to be_persisted
      expect(saved.image).to be_present
      %i(original tiny).each do |style|
        path = saved.image.path(style)
        expect(File).to exist(path)
        expect(FastImage.type(path)).to eq :webp
      end
      # Paperclip keeps the input MIME in attachment metadata; both stored
      # derivatives above must actually be WebP.
      expect(saved.image.content_type).to eq "image/#{format.downcase}"
      expect(saved.reload.image_file_name).to be_present
    end
  end

  it 'does not send non-image data to ImageMagick and still saves a text card' do
    stub_image('not an image', type: 'image/jpeg')
    allow(Paperclip).to receive(:run).and_call_original
    card = make_card
    card.image_remote_url = image_url
    saved = card.save_with_optional_image!
    expect(saved).to be_persisted
    expect(saved.title).to eq 'Article'
    expect(saved.image_file_name).to be_nil
    expect(Paperclip).not_to have_received(:run).with('identify', any_args)
    expect(Paperclip).not_to have_received(:run).with('convert', any_args)
  end

  it 'finishes the link crawl and associates a text card for a disguised video' do
    stub_request(:get, card_url).to_return(
      status: 200,
      body: %(<html><head><meta property="og:title" content="Article"><meta property="og:image" content="#{image_url}"></head><body>Text</body></html>),
      headers: { 'Content-Type' => 'text/html' }
    )
    stub_image(fixture('attachment.webm'), type: 'image/jpeg')
    allow(Paperclip).to receive(:run).and_call_original
    status = Fabricate(:status, text: card_url)
    LinkCrawlWorker.new.perform(status.id)
    card = status.reload.preview_cards.first
    expect(card.title).to eq 'Article'
    expect(card.image_file_name).to be_nil
    expect(StatusStat.find_by(status_id: status.id)).to be_present
    expect(Paperclip).not_to have_received(:run).with('identify', any_args)
    expect(Paperclip).not_to have_received(:run).with('convert', any_args)
  end

  it 'rejects a truncated image header and still saves the card' do
    stub_image("\x89PNG\r\n\x1A\n".b, type: 'image/png')
    card = make_card
    card.image_remote_url = image_url
    saved = card.save_with_optional_image!
    expect(saved).to be_persisted
    expect(saved.image_file_name).to be_nil
  end

  it 'rejects oversize dimensions before invoking the decoder' do
    stub_image(fixture('4096x4097.png'))
    stub_const('Attachmentable::MAX_MATRIX_LIMIT', 1000)
    allow(Paperclip).to receive(:run).and_call_original
    card = make_card
    card.image_remote_url = image_url
    expect(card.save_with_optional_image!.image_file_name).to be_nil
    expect(Paperclip).not_to have_received(:run).with('identify', any_args)
  end

  it 'saves the text card if the real image command runner expires' do
    stub_image(fixture('attachment.jpg'))
    allow(PreviewCardImageGuard::Runner).to receive(:new).and_wrap_original { |m, _| m.call(PreviewCardImageGuard.now - 1) }
    card = make_card
    card.image_remote_url = image_url
    saved = card.save_with_optional_image!
    expect(saved).to be_persisted
    expect(saved.image_file_name).to be_nil
    expect(saved.title).to eq 'Article'
  end

  it 'saves the text card when the secondary image processor fails' do
    stub_image(fixture('attachment.jpg'))
    allow_any_instance_of(Paperclip::BlurhashTranscoder).to receive(:make).and_raise(Terrapin::ExitStatusError, 'invalid pixels')
    card = make_card
    card.image_remote_url = image_url
    expect(card.save_with_optional_image!.reload.image_file_name).to be_nil
  end

  %i(video photo).each do |kind|
    it "uses the stored thumbnail dimensions when a #{kind} becomes a link and its replacement fails" do
      stub_image(fixture('attachment.jpg'))
      card = make_card
      card.assign_attributes(type: kind, width: 1920, height: 1080, image_remote_url: image_url)
      card = card.save_with_optional_image!.reload
      expect([card.width, card.height]).to eq [1920, 1080]
      path = card.image.path(:original)
      size = FastImage.size(path)
      expect(size).to all(be_positive)
      expect(size).not_to eq [1920, 1080]

      replacement = 'https://images.example.org/broken.jpg'
      stub_image('invalid', url: replacement)
      card.assign_attributes(type: :link, width: 0, height: 0, image_remote_url: replacement)
      saved = card.save_with_optional_image!.reload
      expect(saved).to be_link
      expect(saved.image.path(:original)).to eq path
      expect([saved.width, saved.height]).to eq size
    end
  end

  it 'saves the text without reusing player dimensions if the retained original is unavailable' do
    stub_image(fixture('attachment.jpg'))
    card = make_card
    card.assign_attributes(type: :video, width: 1920, height: 1080, image_remote_url: image_url)
    card = card.save_with_optional_image!.reload
    expect(card.image).to receive(:copy_to_local_file).with(:original, anything).and_raise(Errno::ENOENT)
    card.assign_attributes(type: :link, title: 'Updated', image_remote_url: nil)
    saved = card.save_with_optional_image!.reload
    expect(saved.title).to eq 'Updated'
    expect([saved.width, saved.height]).to eq [0, 0]
  end

  it 'preserves the previously stored shared image and its metadata on timeout' do
    stub_image(fixture('attachment.jpg'))
    original = make_card
    original.image_remote_url = image_url
    original = original.save_with_optional_image!
    statuses = [Fabricate(:status), Fabricate(:status)]
    original.statuses << statuses
    before = original.attributes.slice('image_file_name', 'image_content_type', 'image_file_size', 'width', 'height', 'blurhash', 'thumbhash', 'image_description')
    paths = %i(original tiny).map { |style| original.image.path(style) }
    digests = paths.map { |path| Digest::SHA256.file(path).hexdigest }

    allow(PreviewCardImageGuard::Runner).to receive(:new).and_wrap_original { |m, _| m.call(PreviewCardImageGuard.now - 1) }
    original.title = 'Updated article'
    original.width = 0
    original.height = 0
    original.image_description = 'New image description'
    original.image_remote_url = image_url
    saved = original.save_with_optional_image!
    expect(saved.reload.id).to eq original.id
    expect(saved.title).to eq 'Updated article'
    expect(saved.attributes.slice(*before.keys)).to eq before
    expect(paths.map { |path| Digest::SHA256.file(path).hexdigest }).to eq digests
    expect(saved.statuses.pluck(:id)).to match_array(statuses.map(&:id))
  end
end
