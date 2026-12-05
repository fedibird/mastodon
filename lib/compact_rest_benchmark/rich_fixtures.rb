# frozen_string_literal: true

module CompactRestBenchmark
  class RichFixtures < Fixtures
    def build_home_quotes_in_page
      writer = author('page')
      targets = Array.new(4) { push_home(Fabricate(:status, account: writer, text: 'bench page target')) }
      targets.each do |target|
        push_home(Fabricate(:status, account: writer, text: 'bench page quote', quote: target))
      end
      page(name: 'home_quotes_in_page', limit: 20)
    end

    def build_home_rich
      writer = author('rich')
      push_home(Fabricate(:status, account: writer, text: 'bench plain'))
      push_home(Fabricate(:poll, account: writer).status)
      shortcode = "bench#{SecureRandom.hex(2)}"
      Fabricate(:custom_emoji, shortcode: shortcode, domain: nil)
      push_home(Fabricate(:status, account: writer, text: "bench :#{shortcode}:"))
      filter = Fabricate(:custom_filter, account: viewer.account, phrase: 'benchkw', context: %w(home public))
      Fabricate(:custom_filter_keyword, custom_filter: filter, keyword: 'benchkw', whole_word: true)
      push_home(Fabricate(:status, account: writer, text: 'benchkw appears'))
      attach_jpeg(push_home(Fabricate(:status, account: writer, text: 'bench media')))
      page(name: 'home_rich', limit: 20)
    end

    def build_home_only_media
      writer = author('media')
      5.times do |index|
        push_home(Fabricate(:status, account: writer, text: "bench text #{index}"))
        attach_jpeg(push_home(Fabricate(:status, account: writer, text: "bench with media #{index}")))
      end
      page(name: 'home_only_media', limit: 20, only_media: true)
    end

    def build_home_page_max_id
      writer = author('pageid')
      40.times { |index| push_home(Fabricate(:status, account: writer, text: "bench page #{index}")) }
      first = HomeFeed.new(viewer.account).get(20)
      page(name: 'home_page_max_id', limit: 20, max_id: first.last.id)
    end

    def build_list_full_page
      writer = author('list')
      Follow.create!(account: viewer.account, target_account: writer)
      list = List.create!(account: viewer.account, title: 'bench list')
      ListAccount.create!(list: list, account: writer)
      list_ids << list.id
      20.times do |index|
        status = Fabricate(:status, account: writer, text: "bench list #{index}")
        FeedManager.instance.push_to_list(list, status)
      end
      page(name: 'list_full_page', limit: 20, endpoint: :list, list_id: list.id)
    end
  end
end
