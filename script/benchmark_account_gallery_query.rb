# frozen_string_literal: true

# RAILS_ENV=test bundle exec rails runner script/benchmark_account_gallery_query.rb
# Disposable gallery_*_test database only (schema loaded). All large tables
# are session-local synthetic TEMP tables; persistent rows are test accounts.
connection = ActiveRecord::Base.connection
abort 'Use an isolated gallery test database' unless Rails.env.test? && ActiveRecord::Base.connection_db_config.database.match?(/\Agallery_[a-z0-9_]+_test\z/)
abort 'Use a fresh synthetic database' unless connection.select_value('SELECT (SELECT count(*) FROM statuses)+(SELECT count(*) FROM accounts)').to_i.zero?
connection.execute('SET jit=off')
(101..107).each do |id|
  connection.execute("INSERT INTO accounts(id,username,uri,created_at,updated_at) VALUES (#{id},'gallery-bench-#{id}','https://example.invalid/bench/#{id}',now(),now()) ON CONFLICT (id) DO NOTHING")
end
connection.execute(<<~SQL)
  CREATE TEMP TABLE statuses (LIKE public.statuses INCLUDING DEFAULTS);
  ALTER TABLE statuses ADD PRIMARY KEY(id);
  CREATE INDEX gallery_synthetic_status_active ON statuses(account_id,id DESC,visibility,updated_at) WHERE deleted_at IS NULL AND expired_at IS NULL;
  CREATE INDEX gallery_synthetic_status_expired ON statuses(account_id,id DESC) WHERE deleted_at IS NULL AND expired_at IS NOT NULL;
  CREATE TEMP TABLE media_attachments(id bigint, status_id bigint, account_id bigint);
  CREATE INDEX gallery_synthetic_attachment_account ON media_attachments(account_id,status_id DESC);
  CREATE INDEX gallery_synthetic_attachment_status ON media_attachments(status_id);
  CREATE TEMP TABLE preview_cards(id bigint PRIMARY KEY,type integer NOT NULL,url varchar NOT NULL);
  CREATE INDEX gallery_synthetic_video ON preview_cards(id) WHERE type=2 AND url ~* '^https://[^/?#@]+([/?#]|$)';
  CREATE TEMP TABLE preview_cards_statuses(status_id bigint,preview_card_id bigint);
  CREATE INDEX gallery_synthetic_card_status ON preview_cards_statuses(status_id,preview_card_id);
  CREATE TEMP TABLE gallery_video_candidates(status_id bigint,preview_card_id bigint,account_id bigint);
  CREATE INDEX gallery_synthetic_candidate_account ON gallery_video_candidates(account_id,status_id DESC);
  CREATE TEMP TABLE gallery_video_projection_states (LIKE public.gallery_video_projection_states INCLUDING DEFAULTS);
  INSERT INTO gallery_video_projection_states(id,ready,backfill_complete,reconcile_complete) VALUES (1,true,true,true);
  INSERT INTO statuses(id,account_id,visibility,deleted_at,expired_at,quote_id,text,local,created_at,updated_at)
  SELECT i, CASE WHEN i%10 BETWEEN 0 AND 6 THEN 101+i%10 ELSE 110+i%10000 END,
    CASE WHEN i%10=4 OR i%13=0 THEN 2 ELSE 0 END, CASE WHEN i%997=0 THEN now() END, CASE WHEN i%101=0 THEN now() END,
    CASE WHEN i%10=5 OR i%83=0 THEN i-1 END, repeat(md5(i::text),4),true,now(),now() FROM generate_series(1,1000000) i;
  INSERT INTO media_attachments SELECT id,id,account_id FROM statuses WHERE account_id NOT IN(102,103,104,106,107) AND id%29=0;
  INSERT INTO media_attachments SELECT id,id,account_id FROM statuses WHERE account_id NOT IN(102,103,104,106,107) AND id%203=0;
  INSERT INTO preview_cards SELECT id, CASE WHEN account_id IN(106,107) THEN 2 WHEN account_id=103 THEN 0 WHEN account_id=104 THEN CASE WHEN id<1000 THEN 2 ELSE 0 END WHEN id%11=0 THEN 2 ELSE 0 END,
    CASE WHEN account_id=107 OR id%103=0 THEN 'http://' ELSE 'https://' END||'example.invalid/'||id FROM statuses WHERE account_id<>102 AND (account_id IN(103,106,107) OR id%7=1);
  INSERT INTO preview_cards_statuses SELECT id,id FROM preview_cards;
  INSERT INTO preview_cards_statuses SELECT status_id,preview_card_id FROM preview_cards_statuses WHERE status_id%97=0;
  INSERT INTO gallery_video_candidates SELECT DISTINCT pcs.status_id,pcs.preview_card_id,s.account_id FROM preview_cards_statuses pcs JOIN preview_cards pc ON pc.id=pcs.preview_card_id JOIN statuses s ON s.id=pcs.status_id WHERE pc.type=2 AND pc.url ~* '^https://[^/?#@]+([/?#]|$)' AND s.quote_id IS NULL;
SQL
%w(statuses media_attachments preview_cards preview_cards_statuses gallery_video_candidates).each { |table| connection.execute("VACUUM ANALYZE #{table}") }

cases = [
  ['dense owner', 101, true, {}], ['dense anonymous', 101, false, {}], ['zero owner',102,true,{}], ['zero anonymous',102,false,{}],
  ['link-only owner',103,true,{}], ['few old videos',104,true,{}], ['all hidden',105,false,{}], ['quote-only owner',106,true,{}], ['http-only owner',107,true,{}],
  ['historical max',101,true,{max_id: 100000}], ['bounded min',101,true,{min_id:100000,max_id:500000}], ['narrow anonymous',101,false,{min_id:100000,max_id:102000}],
]
ActiveRecord::Base.uncached do
  cases.each do |label,id,owner,page|
    account = Account.find(id)
    feed = AccountStatusesFeed.new(account, owner ? account : nil, only_media: true, include_external_media: true)
    limit = 40
    scope = feed.relation
    ascending = page[:min_id].present?
    page_scope = ->(s) do
      if ascending
        s.paginate_by_min_id(limit,page[:min_id],page[:max_id])
      else
        s.paginate_by_max_id(limit,page[:max_id],page[:since_id])
      end
    end
    original = if owner
                 branches = [scope.where(expired_at: nil),scope.where.not(expired_at:nil)].map { |s| "(#{page_scope.call(s).to_sql})" }
                 Status.include_expired.from("(#{branches.join(' UNION ALL ')}) AS statuses").reorder(id: ascending ? :asc : :desc).limit(limit).to_sql
               else
                 page_scope.call(scope).to_sql
               end
    candidate = AccountGalleryPage.new(account_id: id,scope: feed.relation_without_media,media_scope: feed.media_scope,limit:limit,page:page,owner:owner,adaptive:!owner).to_sql
    expected = nil
    [original,candidate].each_with_index do |query,i|
      times = 6.times.map do |run|
        start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
        rows = connection.select_all(query).map { |r| r.fetch('id') }
        ms = (Process.clock_gettime(Process::CLOCK_MONOTONIC)-start)*1000
        expected ||= rows
        raise "Result mismatch #{label} #{i}" unless rows == expected
        ms unless run.zero?
      end.compact
      puts "#{label} | #{i.zero? ? 'old' : 'candidate'} | #{times.sort[2].round(3)} ms | max #{times.max.round(3)} | #{expected.size} ids"
    end
  end
end
