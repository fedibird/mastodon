\set ON_ERROR_STOP on
\timing on
-- Disposable database, synthetic temporary tables only.
SET jit=off;
CREATE TEMP TABLE statuses(id bigint PRIMARY KEY, account_id bigint NOT NULL, visibility int NOT NULL, deleted_at timestamp, expired_at timestamp, quote_id bigint, body text);
CREATE INDEX statuses_account_active ON statuses(account_id,id DESC,visibility) WHERE deleted_at IS NULL AND expired_at IS NULL;
CREATE INDEX statuses_account_expired ON statuses(account_id,id DESC) WHERE deleted_at IS NULL AND expired_at IS NOT NULL;
CREATE TEMP TABLE media_attachments(id bigserial PRIMARY KEY,status_id bigint,account_id bigint);
CREATE INDEX media_account_status ON media_attachments(account_id,status_id DESC);
CREATE INDEX media_status ON media_attachments(status_id);
CREATE TEMP TABLE preview_cards(id bigint PRIMARY KEY,type int NOT NULL,url text NOT NULL);
CREATE TEMP TABLE preview_cards_statuses(status_id bigint,preview_card_id bigint);
CREATE INDEX card_status ON preview_cards_statuses(status_id,preview_card_id);
-- account 1 dense; 2 no cards/attachments; 3 only link cards; 4 a handful of old videos; 5 no visible media; 6 videos on quotes only; 7 invalid HTTP video URLs only.
INSERT INTO statuses SELECT i, CASE WHEN i%10 BETWEEN 0 AND 6 THEN 1+i%10 ELSE 10+i%10000 END, CASE WHEN i%10=4 OR i%13=0 THEN 2 ELSE 0 END, CASE WHEN i%997=0 THEN now() END, CASE WHEN i%101=0 THEN now() END, CASE WHEN i%10=5 OR i%83=0 THEN i-1 END, repeat(md5(i::text),4) FROM generate_series(1,1000000) i;
INSERT INTO media_attachments(status_id,account_id) SELECT id,account_id FROM statuses WHERE account_id NOT IN (2,3,4,6,7) AND id%29=0;
INSERT INTO media_attachments(status_id,account_id) SELECT id,account_id FROM statuses WHERE account_id NOT IN (2,3,4,6,7) AND id%203=0;
INSERT INTO preview_cards SELECT i,CASE WHEN s.account_id IN (6,7) THEN 2 WHEN s.account_id=3 THEN 0 WHEN s.account_id=4 THEN CASE WHEN i<1000 THEN 2 ELSE 0 END WHEN i%11=0 THEN 2 ELSE 0 END, CASE WHEN s.account_id=7 OR i%103=0 THEN 'http://' ELSE 'https://' END||'example.invalid/'||i FROM statuses s CROSS JOIN LATERAL (SELECT s.id AS i) ids WHERE s.account_id<>2 AND (s.account_id IN(3,6,7) OR i%7=1);
INSERT INTO preview_cards_statuses SELECT id,id FROM preview_cards;
-- Duplicate association rows and same-post attachment/card overlap.
INSERT INTO preview_cards_statuses SELECT status_id,preview_card_id FROM preview_cards_statuses WHERE status_id%97=0;
-- Alternative no-projection indexes (global video-first).
CREATE INDEX card_reverse ON preview_cards_statuses(preview_card_id,status_id);
-- Owner-only alternative: all cards, no copied type/url.
ALTER TABLE preview_cards_statuses ADD COLUMN account_id bigint;
UPDATE preview_cards_statuses pcs SET account_id=s.account_id FROM statuses s WHERE s.id=pcs.status_id;
CREATE INDEX card_owner_status ON preview_cards_statuses(account_id,status_id DESC,preview_card_id);
SELECT pg_relation_size('card_owner_status') AS owner_index_bytes,pg_relation_size('card_reverse') AS new_reverse_index_bytes;
CREATE INDEX eligible_cards ON preview_cards(id) WHERE type=2 AND url ~* '^https://[^/?#@]+([/?#]|$)';
-- Sparse sidecar prototype: candidate, not an authorization decision. Keep deleted/expired; exclude quotes to avoid scanning quote-only histories. Production maintenance would need quote transition handling.
CREATE TEMP TABLE gallery_video_candidates(status_id bigint NOT NULL,preview_card_id bigint NOT NULL,account_id bigint NOT NULL,PRIMARY KEY(status_id,preview_card_id));
CREATE INDEX gallery_video_account_status ON gallery_video_candidates(account_id,status_id DESC);
INSERT INTO gallery_video_candidates SELECT DISTINCT pcs.status_id,pcs.preview_card_id,s.account_id FROM preview_cards_statuses pcs JOIN preview_cards pc ON pc.id=pcs.preview_card_id JOIN statuses s ON s.id=pcs.status_id WHERE pc.type=2 AND pc.url ~* '^https://[^/?#@]+([/?#]|$)' AND s.quote_id IS NULL;
-- Alternative stored status eligibility: positive-only backfill, not a full default rewrite.
ALTER TABLE statuses ADD COLUMN gallery_media boolean NOT NULL DEFAULT false;
UPDATE statuses s SET gallery_media=true FROM (
 SELECT DISTINCT m.status_id FROM media_attachments m JOIN statuses st ON st.id=m.status_id AND st.account_id=m.account_id
 UNION SELECT status_id FROM gallery_video_candidates
) c WHERE s.id=c.status_id;
CREATE INDEX status_gallery_account ON statuses(account_id,id DESC,visibility) WHERE gallery_media AND deleted_at IS NULL;
SELECT pg_relation_size('status_gallery_account') AS status_flag_index_bytes;
VACUUM ANALYZE statuses;
VACUUM ANALYZE media_attachments;
VACUUM ANALYZE preview_cards;
VACUUM ANALYZE preview_cards_statuses;
VACUUM ANALYZE gallery_video_candidates;
SELECT count(*) AS candidates,pg_relation_size('gallery_video_candidates') AS heap_bytes,pg_indexes_size('gallery_video_candidates') AS indexes_bytes FROM gallery_video_candidates;
-- Build plans with literal bounds to reproduce Rails queries; compare exact ordered arrays, not counts only.
CREATE OR REPLACE FUNCTION pg_temp.gallery_queries(a bigint, lo bigint, hi bigint, owner boolean, asc_order boolean) RETURNS TABLE(method text,sql text) LANGUAGE plpgsql AS $$
DECLARE d text:=CASE WHEN asc_order THEN 'ASC' ELSE 'DESC' END;
  vis text:=CASE WHEN owner THEN '' ELSE ' AND s.expired_at IS NULL AND s.visibility IN (0,1)' END;
  permit text:=format('s.account_id=%s AND s.deleted_at IS NULL%s AND s.id>%s AND s.id<%s',a,vis,lo,hi);
  media text:=format('EXISTS (SELECT 1 FROM media_attachments m WHERE m.status_id=s.id AND m.account_id=%s OFFSET 0)',a);
  video text:='s.quote_id IS NULL AND EXISTS(SELECT 1 FROM preview_cards_statuses pcs JOIN preview_cards pc ON pc.id=pcs.preview_card_id WHERE pcs.status_id=s.id AND pc.type=2 AND pc.url ~* ''^https://[^/?#@]+([/?#]|$)'' OFFSET 0)';
  scan text:=format('SELECT s.id FROM statuses s WHERE %s AND (%s OR (%s))',permit,media,video);
  av text:=format('SELECT DISTINCT status_id FROM media_attachments WHERE account_id=%s AND status_id>%s AND status_id<%s ORDER BY status_id %s',a,lo,hi,d);
  vv text:=format('SELECT DISTINCT status_id FROM gallery_video_candidates WHERE account_id=%s AND status_id>%s AND status_id<%s ORDER BY status_id %s',a,lo,hi,d);
  gv text:=format('SELECT DISTINCT pcs.status_id FROM preview_cards pc JOIN preview_cards_statuses pcs ON pc.id=pcs.preview_card_id WHERE pc.type=2 AND pc.url ~* ''^https://[^/?#@]+([/?#]|$)'' AND pcs.status_id>%s AND pcs.status_id<%s ORDER BY pcs.status_id %s',lo,hi,d);
  ov text:=format('SELECT DISTINCT pcs.status_id FROM preview_cards_statuses pcs JOIN preview_cards pc ON pc.id=pcs.preview_card_id WHERE pcs.account_id=%s AND pc.type=2 AND pc.url ~* ''^https://[^/?#@]+([/?#]|$)'' AND pcs.status_id>%s AND pcs.status_id<%s ORDER BY pcs.status_id %s',a,lo,hi,d);
  ab text:=format('SELECT s.id FROM (%s) c JOIN LATERAL (SELECT s.id FROM statuses s WHERE s.id=c.status_id AND %s AND %s OFFSET 0) s ON true ORDER BY c.status_id %s LIMIT 40',av,permit,media,d);
  vb text:=format('SELECT s.id FROM (%s) c JOIN LATERAL (SELECT s.id FROM statuses s WHERE s.id=c.status_id AND %s AND (%s) OFFSET 0) s ON true ORDER BY c.status_id %s LIMIT 40',vv,permit,video,d);
  ob text:=format('SELECT s.id FROM (%s) c JOIN LATERAL (SELECT s.id FROM statuses s WHERE s.id=c.status_id AND %s AND (%s) OFFSET 0) s ON true ORDER BY c.status_id %s LIMIT 40',ov,permit,video,d);
  gb text:=format('SELECT s.id FROM (%s) c JOIN LATERAL (SELECT s.id FROM statuses s WHERE s.id=c.status_id AND %s AND (%s) OFFSET 0) s ON true ORDER BY c.status_id %s LIMIT 40',gv,permit,video,d);
BEGIN
  method:='status_scan'; sql:=CASE WHEN owner THEN format('SELECT id FROM ((%s AND s.expired_at IS NULL ORDER BY s.id %s LIMIT 40) UNION ALL (%s AND s.expired_at IS NOT NULL ORDER BY s.id %s LIMIT 40)) t ORDER BY id %s LIMIT 40',scan,d,scan,d,d) ELSE format('%s ORDER BY s.id %s LIMIT 40',scan,d) END; RETURN NEXT;
  method:='global_video_first'; sql:=format('(%s) UNION (%s) ORDER BY id %s LIMIT 40',ab,gb,d); RETURN NEXT;
  method:='owner_card_first'; sql:=format('(%s) UNION (%s) ORDER BY id %s LIMIT 40',ab,ob,d); RETURN NEXT;
  method:='status_flag'; sql:=format('SELECT s.id FROM statuses s WHERE %s AND s.gallery_media AND (%s OR (%s)) ORDER BY s.id %s LIMIT 40',permit,media,video,d); RETURN NEXT;
  method:='sidecar_first'; sql:=format('(%s) UNION (%s) ORDER BY id %s LIMIT 40',ab,vb,d); RETURN NEXT;
  -- Non-owner: first bound candidate rows (duplicates overestimate, safe for a strategy decision).
  -- If <=256, direct candidate-first, otherwise probe at most 257 permission-only IDs.
  -- The entire decision stays in the SELECT's snapshot. Owner stays candidate-first.
  method:='sidecar_adaptive';
  IF owner THEN sql:=format('(%s) UNION (%s) ORDER BY id %s LIMIT 40',ab,vb,d);
  ELSE sql:=format($q$
    WITH candidate_probe AS MATERIALIZED (
      SELECT count(*)>256 AS many FROM (
        (SELECT status_id FROM media_attachments WHERE account_id=%1$s AND status_id>%2$s AND status_id<%3$s ORDER BY status_id %5$s LIMIT 257)
        UNION ALL
        (SELECT status_id FROM gallery_video_candidates WHERE account_id=%1$s AND status_id>%2$s AND status_id<%3$s ORDER BY status_id %5$s LIMIT 257)
      ) c
    ), permitted AS MATERIALIZED (
      SELECT s.id FROM statuses s WHERE (SELECT many FROM candidate_probe) AND %4$s ORDER BY s.id %5$s LIMIT 257
    ), small AS MATERIALIZED (SELECT (SELECT many FROM candidate_probe) AND count(*)<=256 AS yes FROM permitted)
    SELECT id FROM (
      (SELECT s.id FROM permitted p JOIN LATERAL (SELECT s.id FROM statuses s WHERE s.id=p.id AND (%6$s OR (%7$s)) OFFSET 0) s ON true WHERE (SELECT yes FROM small) ORDER BY s.id %5$s LIMIT 40)
      UNION ALL
      (SELECT id FROM ((%8$s) UNION (%9$s) ORDER BY id %5$s LIMIT 40) c WHERE NOT (SELECT yes FROM small))
    ) q ORDER BY id %5$s LIMIT 40
  $q$,a,lo,hi,permit,d,media,video,ab,vb); END IF;
  RETURN NEXT;
END $$;
CREATE TEMP TABLE cases(label text,a bigint,lo bigint,hi bigint,owner boolean,asc_order boolean);
INSERT INTO cases VALUES ('dense public',1,0,1000001,false,false),('dense owner',1,0,1000001,true,false),('zero owner',2,0,1000001,true,false),('zero public',2,0,1000001,false,false),('link-only owner',3,0,1000001,true,false),('few old videos',4,0,1000001,true,false),('all media hidden',5,0,1000001,false,false),('historical max',1,0,100000,true,false),('bounded min',1,100000,500000,true,true),('narrow zero',2,100000,101000,true,true),('small permitted',1,100000,102000,false,false),('quote-only owner',6,0,1000001,true,false),('http-only owner',7,0,1000001,true,false);
CREATE TEMP TABLE results(label text, method text, run int, ms double precision, ids bigint[]);
DO $$ DECLARE c record; q record; r int; t timestamptz; v bigint[]; expected bigint[];
BEGIN FOR c IN SELECT * FROM cases LOOP
  expected:=NULL;
  FOR q IN SELECT * FROM pg_temp.gallery_queries(c.a,c.lo,c.hi,c.owner,c.asc_order) LOOP
    FOR r IN 0..5 LOOP
      t:=clock_timestamp(); EXECUTE 'SELECT ARRAY('||q.sql||')' INTO v;
      IF r>0 THEN INSERT INTO results VALUES(c.label,q.method,r,extract(epoch FROM clock_timestamp()-t)*1000,v); END IF;
      IF expected IS NULL THEN expected:=v; ELSIF expected IS DISTINCT FROM v THEN RAISE EXCEPTION 'mismatch % %',c.label,q.method; END IF;
    END LOOP;
  END LOOP;
END LOOP; END $$;
SELECT label,method,min(cardinality(ids)) hits,round(percentile_cont(0.5) WITHIN GROUP(ORDER BY ms)::numeric,3) median_ms,round(max(ms)::numeric,3) max_ms FROM results GROUP BY label,method ORDER BY label,method;
SELECT sql FROM pg_temp.gallery_queries(2,0,1000001,true,false) WHERE method='status_flag' \gset
EXPLAIN (ANALYZE,BUFFERS) :sql;
SELECT sql FROM pg_temp.gallery_queries(5,0,1000001,false,false) WHERE method='sidecar_adaptive' \gset
EXPLAIN (ANALYZE,BUFFERS) :sql;
