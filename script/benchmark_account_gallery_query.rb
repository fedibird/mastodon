# frozen_string_literal: true

# RAILS_ENV=test bundle exec rails runner script/benchmark_account_gallery_query.rb
# Disposable gallery_*_test database only (schema loaded). All large tables
# are session-local synthetic TEMP tables; test accounts are session-local too.
connection = ActiveRecord::Base.connection
abort 'Use an isolated gallery test database' unless Rails.env.test? && ActiveRecord::Base.connection_db_config.database.match?(/\Agallery_[a-z0-9_]+_test\z/)
$stdout.sync = true
connection.execute('SET jit=off')
connection.execute("SET statement_timeout='120s'")
connection.execute('CREATE TEMP TABLE accounts (LIKE public.accounts INCLUDING DEFAULTS, PRIMARY KEY(id))')
(101..110).each do |id|
  connection.execute("INSERT INTO accounts(id,username,uri,created_at,updated_at) VALUES (#{id},'gallery-bench-#{id}','https://example.invalid/bench/#{id}',now(),now()) ON CONFLICT (id) DO NOTHING")
end
connection.execute(<<~SQL)
  CREATE TEMP TABLE tags (LIKE public.tags INCLUDING DEFAULTS, PRIMARY KEY(id));
  INSERT INTO tags(id,name,created_at,updated_at) VALUES (1,'gallery',now(),now());
  CREATE TEMP TABLE statuses_tags(status_id bigint, tag_id bigint, UNIQUE(tag_id,status_id));
  CREATE INDEX gallery_synthetic_tag_status ON statuses_tags(status_id);
  CREATE TEMP TABLE statuses (LIKE public.statuses INCLUDING DEFAULTS);
  ALTER TABLE statuses ADD PRIMARY KEY(id);
  CREATE INDEX gallery_synthetic_status_active ON statuses(account_id,id DESC,visibility,updated_at) WHERE deleted_at IS NULL AND expired_at IS NULL;
  CREATE INDEX gallery_synthetic_status_expired ON statuses(account_id,id DESC) WHERE deleted_at IS NULL AND expired_at IS NOT NULL;
  CREATE TEMP TABLE media_attachments(id bigint, status_id bigint, account_id bigint);
  CREATE INDEX gallery_synthetic_attachment_account ON media_attachments(account_id,status_id DESC);
  CREATE INDEX gallery_synthetic_attachment_status ON media_attachments(status_id);
  CREATE TEMP TABLE preview_cards(id bigint PRIMARY KEY,type integer NOT NULL,url varchar NOT NULL);
  CREATE TEMP TABLE preview_cards_statuses(status_id bigint,preview_card_id bigint);
  CREATE INDEX gallery_synthetic_card_status ON preview_cards_statuses(status_id,preview_card_id);
  INSERT INTO statuses(id,account_id,visibility,deleted_at,expired_at,quote_id,text,local,created_at,updated_at)
  SELECT i, CASE WHEN i%10 BETWEEN 0 AND 6 THEN 101+i%10 ELSE 110+i%10000 END,
    CASE WHEN i%10=4 OR i%13=0 THEN 2 ELSE 0 END, CASE WHEN i%997=0 THEN now() END, CASE WHEN i%101=0 THEN now() END,
    CASE WHEN i%10=5 OR i%83=0 THEN i-1 END, repeat(md5(i::text),4),true,now(),now() FROM generate_series(1,1000000) i;
  INSERT INTO media_attachments SELECT id,id,account_id FROM statuses WHERE account_id NOT IN(102,103,104,106,107) AND id%29=0;
  INSERT INTO media_attachments SELECT id,id,account_id FROM statuses WHERE account_id NOT IN(102,103,104,106,107) AND id%203=0;
  INSERT INTO statuses_tags SELECT min(id),1 FROM statuses WHERE account_id=103;
  INSERT INTO preview_cards SELECT id, CASE WHEN account_id IN(106,107) THEN 2 WHEN account_id=103 THEN 0 WHEN account_id=104 THEN CASE WHEN id<1000 THEN 2 ELSE 0 END WHEN id%11=0 THEN 2 ELSE 0 END,
    CASE WHEN account_id=107 OR id%103=0 THEN 'http://' ELSE 'https://' END||'example.invalid/'||id FROM statuses WHERE account_id<>102 AND (account_id IN(103,106,107) OR id%7=1);
  INSERT INTO statuses(id,account_id,visibility,text,local,created_at,updated_at)
  SELECT i,108,2,'shared hidden video',true,now(),now() FROM generate_series(1000001,1100000) i;
  INSERT INTO statuses(id,account_id,visibility,text,local,created_at,updated_at)
  SELECT i,108,0,'visible post',true,now(),now() FROM generate_series(1100001,1100257) i;
  INSERT INTO statuses(id,account_id,visibility,text,local,created_at,updated_at)
  SELECT id+200000,109,visibility,text,local,created_at,updated_at FROM statuses WHERE account_id=108;
  INSERT INTO media_attachments SELECT id,id,109 FROM statuses WHERE id BETWEEN 1300218 AND 1300257;
  INSERT INTO preview_cards_statuses SELECT id,id FROM preview_cards;
  INSERT INTO preview_cards VALUES (1000001,2,'https://example.invalid/shared');
  INSERT INTO preview_cards_statuses SELECT i,1000001 FROM generate_series(1000001,1100000) i;
  INSERT INTO preview_cards_statuses SELECT i,1000001 FROM generate_series(1200001,1300000) i;
  INSERT INTO preview_cards_statuses SELECT status_id,preview_card_id FROM preview_cards_statuses WHERE status_id%97=0;
SQL
%w(tags statuses_tags statuses media_attachments preview_cards preview_cards_statuses).each { |table| connection.execute("VACUUM ANALYZE #{table}") }

cases = [
  ['empty owner', 110, :owner, {}],
  ['hidden + 256', 108, :anonymous, { max_id: 1_100_257 }],
  ['hidden + 257', 108, :anonymous, { max_id: 1_100_258 }],
  ['hidden + 257 incl 40 attachments', 109, :anonymous, {}],
  ['signed nonfollower 257', 108, :nonfollower, {}],
  ['dense owner', 101, :owner, {}],
  ['dense anonymous', 101, :anonymous, {}],
  ['zero owner', 102, :owner, {}],
  ['zero anonymous', 102, :anonymous, {}],
  ['zero signed nonfollower', 102, :nonfollower, {}],
  ['link-only owner', 103, :owner, {}],
  ['sparse tag on links', 103, :owner, {}, 'gallery'],
  ['few old videos', 104, :owner, {}],
  ['all hidden', 105, :anonymous, {}],
  ['quote-only owner', 106, :owner, {}],
  ['http-only owner', 107, :owner, {}],
  ['historical max', 101, :owner, { max_id: 100_000 }],
  ['bounded min', 101, :owner, { min_id: 100_000, max_id: 500_000 }],
  ['narrow anonymous', 101, :anonymous, { min_id: 100_000, max_id: 102_000 }],
]

runs = Integer(ENV.fetch('GALLERY_RUNS', 5))
abort 'Use an odd number of runs in 1..15' unless runs.odd? && runs.between?(1, 15)

ActiveRecord::Base.uncached do
  cases.each do |label, id, role, page, tag|
    account = Account.find(id)
    viewer = case role
             when :owner then account
             when :nonfollower then Account.find(103)
             end
    feed = AccountStatusesFeed.new(account, viewer, only_media: true, include_external_media: true, tagged: tag)
    limit = 40
    scope = feed.relation
    ascending = page[:min_id].present?
    page_scope = lambda do |relation|
      if ascending
        relation.paginate_by_min_id(limit, page[:min_id], page[:max_id])
      else
        relation.paginate_by_max_id(limit, page[:max_id], page[:since_id])
      end
    end

    # Reference: correlated live media predicate, including both owner ranges.
    original = if role == :owner
                 branches = [scope.where(expired_at: nil), scope.where.not(expired_at: nil)].map { |s| "(#{page_scope.call(s).to_sql})" }
                 Status.include_expired.from("(#{branches.join(' UNION ALL ')}) AS statuses").reorder(id: ascending ? :asc : :desc).limit(limit).to_sql
               else
                 page_scope.call(scope).to_sql
               end
    windows = AccountGalleryPage.new(
      account_id: id,
      scope: feed.relation(include_media: false),
      limit: limit,
      page: page,
      viewer: viewer,
      tagged: tag.present?
    ).to_sql
    if ENV['GALLERY_PLAN']
      puts label
      puts connection.select_rows("EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) #{windows}").flatten
    end

    expected = nil
    timings = { reference: [], windows: [] }
    queries = { reference: original, windows: windows }
    (runs + 1).times do |run|
      queries.keys.rotate(run % 2).each do |method|
        start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
        rows = connection.select_all(queries.fetch(method)).map { |row| row.fetch('id') }
        ms = (Process.clock_gettime(Process::CLOCK_MONOTONIC) - start) * 1000
        expected ||= rows
        raise "Result mismatch #{label} #{method}" unless rows == expected && rows.uniq == rows

        timings.fetch(method) << ms unless run.zero?
      end
    end
    timings.each do |method, samples|
      puts "#{label} | #{method} | #{samples.sort[runs / 2].round(3)} ms | max #{samples.max.round(3)} | #{expected.size} ids"
    end
  end
end
