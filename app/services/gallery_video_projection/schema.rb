# frozen_string_literal: true

module GalleryVideoProjection
  module Schema
    # The projection is a retrieval accelerator, not a permission source.
    # Keep the predicate identical to AccountStatusesFeed#media_scope.
    # Source rows can have duplicate pairs; re-evaluate existence, not counts.
    # PostgreSQL functions are VOLATILE (fresh snapshots under READ COMMITTED).
    DEFINITIONS_SQL = <<~SQL.freeze
      CREATE OR REPLACE FUNCTION gallery_video_eligible(card_type integer, card_url varchar) RETURNS boolean
      LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
        SELECT card_type = 2 AND card_url ~* '^https://[^/?#@]+([/?#]|$)'
      $$;

      -- Row locks cannot serialize creation of a missing referenced row.
      -- Namespace xact locks used for INSERT and exceptional orphan repair.
      CREATE OR REPLACE FUNCTION gallery_video_require_rc() RETURNS void
      LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
      BEGIN
        IF current_setting('transaction_isolation') <> 'read committed' THEN
          RAISE EXCEPTION 'gallery video source writers require READ COMMITTED' USING ERRCODE = '0A000';
        END IF;
      END $$;
      CREATE OR REPLACE FUNCTION gallery_video_creation_lock(kind text, object_id bigint) RETURNS void
      LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$ SELECT pg_advisory_xact_lock(hashtextextended('gallery_video:' || kind || ':' || object_id::text, 0)) $$;
      CREATE OR REPLACE FUNCTION gallery_video_object_creating() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
      BEGIN
        PERFORM gallery_video_require_rc();
        PERFORM gallery_video_creation_lock(TG_TABLE_NAME, NEW.id);
        RETURN NEW;
      END $$;
      DROP TRIGGER IF EXISTS gallery_video_status_creating ON statuses;
      CREATE TRIGGER gallery_video_status_creating BEFORE INSERT ON statuses
        FOR EACH ROW EXECUTE FUNCTION gallery_video_object_creating();
      DROP TRIGGER IF EXISTS gallery_video_card_creating ON preview_cards;
      CREATE TRIGGER gallery_video_card_creating BEFORE INSERT ON preview_cards
        FOR EACH ROW EXECUTE FUNCTION gallery_video_object_creating();

      CREATE OR REPLACE FUNCTION gallery_video_immutable_id() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
      BEGIN
        IF OLD.id IS DISTINCT FROM NEW.id THEN RAISE EXCEPTION 'gallery video source IDs are immutable' USING ERRCODE = '0A000'; END IF;
        RETURN NEW;
      END $$;
      DROP TRIGGER IF EXISTS gallery_video_status_id_immutable ON statuses;
      CREATE TRIGGER gallery_video_status_id_immutable BEFORE UPDATE OF id ON statuses FOR EACH ROW EXECUTE FUNCTION gallery_video_immutable_id();
      DROP TRIGGER IF EXISTS gallery_video_card_id_immutable ON preview_cards;
      CREATE TRIGGER gallery_video_card_id_immutable BEFORE UPDATE OF id ON preview_cards FOR EACH ROW EXECUTE FUNCTION gallery_video_immutable_id();

      CREATE OR REPLACE FUNCTION gallery_video_sync_pair(sid bigint, cid bigint) RETURNS void
      LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
      DECLARE owner_id bigint; quoted_id bigint;
      BEGIN
        -- Serializes duplicate inserts/deletes and owner/quote changes. Do not
        -- update statuses. No card lock here: status updates/deletes may carry
        -- the status lock already, and a card refresh may be waiting on it.
        SELECT account_id, quote_id INTO owner_id, quoted_id FROM statuses WHERE id = sid FOR NO KEY UPDATE;
        IF NOT FOUND THEN
          PERFORM gallery_video_creation_lock('statuses', sid);
          SELECT account_id, quote_id INTO owner_id, quoted_id FROM statuses WHERE id = sid FOR NO KEY UPDATE;
        END IF;
        IF FOUND AND quoted_id IS NULL AND EXISTS (
          SELECT 1 FROM preview_cards_statuses pcs JOIN preview_cards pc ON pc.id = pcs.preview_card_id
          WHERE pcs.status_id = sid AND pcs.preview_card_id = cid AND gallery_video_eligible(pc.type, pc.url)
        ) THEN
          INSERT INTO gallery_video_candidates(status_id, preview_card_id, account_id) VALUES (sid, cid, owner_id)
          ON CONFLICT (status_id, preview_card_id) DO UPDATE SET account_id = EXCLUDED.account_id
          WHERE gallery_video_candidates.account_id IS DISTINCT FROM EXCLUDED.account_id;
        ELSE
          DELETE FROM gallery_video_candidates WHERE status_id = sid AND preview_card_id = cid;
        END IF;
      END $$;

      CREATE OR REPLACE FUNCTION gallery_video_assoc_changed() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
      DECLARE eligible boolean;
      BEGIN
        IF TG_OP = 'UPDATE' AND (OLD.status_id, OLD.preview_card_id) = (NEW.status_id, NEW.preview_card_id) THEN RETURN NULL; END IF;
        PERFORM gallery_video_require_rc();
        IF TG_OP <> 'DELETE' THEN
          -- SHARE conflicts with card type/URL updates; the card transition
          -- cannot miss this association while it is being attached.
          SELECT gallery_video_eligible(type, url) INTO eligible FROM preview_cards WHERE id = NEW.preview_card_id FOR SHARE;
          IF NOT FOUND THEN
            PERFORM gallery_video_creation_lock('preview_cards', NEW.preview_card_id);
            SELECT gallery_video_eligible(type, url) INTO eligible FROM preview_cards WHERE id = NEW.preview_card_id FOR SHARE;
          END IF;
        END IF;
        IF TG_OP <> 'INSERT' THEN
          PERFORM gallery_video_sync_pair(OLD.status_id, OLD.preview_card_id);
        END IF;
        IF TG_OP <> 'DELETE' AND eligible IS TRUE THEN
          PERFORM gallery_video_sync_pair(NEW.status_id, NEW.preview_card_id);
        END IF;
        RETURN NULL;
      END $$;
      DROP TRIGGER IF EXISTS gallery_video_assoc_changed ON preview_cards_statuses;
      CREATE TRIGGER gallery_video_assoc_changed AFTER INSERT OR UPDATE OR DELETE ON preview_cards_statuses
        FOR EACH ROW EXECUTE FUNCTION gallery_video_assoc_changed();

      CREATE OR REPLACE FUNCTION gallery_video_card_changed() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
      DECLARE sid bigint;
      BEGIN
        IF TG_OP = 'DELETE' THEN
          PERFORM gallery_video_require_rc();
          IF NOT gallery_video_eligible(OLD.type, OLD.url) AND NOT EXISTS (SELECT 1 FROM gallery_video_candidates WHERE preview_card_id = OLD.id) THEN RETURN NULL; END IF;
          FOR sid IN SELECT status_id FROM preview_cards_statuses WHERE preview_card_id = OLD.id
                     UNION SELECT status_id FROM gallery_video_candidates WHERE preview_card_id = OLD.id ORDER BY status_id
          LOOP
            PERFORM gallery_video_sync_pair(sid, OLD.id);
          END LOOP;
          RETURN NULL;
        END IF;
        IF TG_OP = 'UPDATE' AND gallery_video_eligible(OLD.type, OLD.url) = gallery_video_eligible(NEW.type, NEW.url) THEN RETURN NULL; END IF;
        IF TG_OP = 'INSERT' AND NOT gallery_video_eligible(NEW.type, NEW.url) THEN RETURN NULL; END IF;
        PERFORM gallery_video_require_rc();
        -- Card may be shared. The card row is already locked by its writer;
        -- walk statuses in ID order, then re-read current source membership.
        FOR sid IN SELECT status_id FROM preview_cards_statuses WHERE preview_card_id = NEW.id
                   UNION SELECT status_id FROM gallery_video_candidates WHERE preview_card_id = NEW.id ORDER BY status_id
        LOOP
          PERFORM gallery_video_sync_pair(sid, NEW.id);
        END LOOP;
        RETURN NULL;
      END $$;
      DROP TRIGGER IF EXISTS gallery_video_card_changed ON preview_cards;
      CREATE TRIGGER gallery_video_card_changed AFTER INSERT OR UPDATE OF type, url OR DELETE ON preview_cards
        FOR EACH ROW EXECUTE FUNCTION gallery_video_card_changed();

      CREATE OR REPLACE FUNCTION gallery_video_status_changed() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
      DECLARE cid bigint;
      BEGIN
        IF TG_OP = 'DELETE' THEN
          PERFORM gallery_video_require_rc();
          DELETE FROM gallery_video_candidates WHERE status_id = OLD.id;
          RETURN NULL;
        END IF;
        IF TG_OP = 'UPDATE' AND (OLD.account_id, OLD.quote_id) IS NOT DISTINCT FROM (NEW.account_id, NEW.quote_id) THEN RETURN NULL; END IF;
        -- The ordinary new post has no card association yet. One indexed
        -- existence probe avoids the pair-union and second isolation check.
        IF TG_OP = 'INSERT' AND NOT EXISTS (SELECT 1 FROM preview_cards_statuses WHERE status_id = NEW.id) THEN RETURN NULL; END IF;
        PERFORM gallery_video_require_rc();
        -- INSERT covers existing orphan associations repaired by creation of
        -- the status; normal posting has no association at this point.
        IF NEW.quote_id IS NOT NULL THEN
          DELETE FROM gallery_video_candidates WHERE status_id = NEW.id;
          RETURN NULL;
        END IF;
        FOR cid IN SELECT preview_card_id FROM preview_cards_statuses WHERE status_id = NEW.id
                   UNION SELECT preview_card_id FROM gallery_video_candidates WHERE status_id = NEW.id ORDER BY preview_card_id
        LOOP
          PERFORM gallery_video_sync_pair(NEW.id, cid);
        END LOOP;
        RETURN NULL;
      END $$;
      DROP TRIGGER IF EXISTS gallery_video_status_changed ON statuses;
      CREATE TRIGGER gallery_video_status_changed AFTER INSERT OR UPDATE OF account_id, quote_id OR DELETE ON statuses
        FOR EACH ROW EXECUTE FUNCTION gallery_video_status_changed();

      -- Each backfill/reconciliation transaction locks at most one card and
      -- takes status locks in increasing ID order. A popular card is chunked.
      CREATE OR REPLACE FUNCTION gallery_video_backfill_batch(batch_size integer) RETURNS integer
      LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
      DECLARE cursor_card bigint; cursor_status bigint; completed boolean; cid bigint; sid bigint; n integer := 0;
      BEGIN
        PERFORM gallery_video_require_rc();
        IF batch_size IS NULL OR batch_size < 1 OR batch_size > 1000 THEN RAISE EXCEPTION 'batch_size outside 1..1000'; END IF;
        INSERT INTO gallery_video_projection_states(id) VALUES (1) ON CONFLICT (id) DO NOTHING;
        SELECT last_card_id, last_status_id, backfill_complete INTO cursor_card, cursor_status, completed
          FROM gallery_video_projection_states WHERE id = 1 FOR UPDATE;
        IF completed THEN RETURN 0; END IF;
        SELECT pc.id INTO cid FROM preview_cards pc WHERE pc.type = 2 AND pc.url ~* '^https://[^/?#@]+([/?#]|$)'
          AND pc.id >= cursor_card AND EXISTS (SELECT 1 FROM preview_cards_statuses pcs WHERE pcs.preview_card_id = pc.id
              AND (pc.id > cursor_card OR pcs.status_id > cursor_status)) ORDER BY pc.id LIMIT 1 FOR SHARE;
        IF NOT FOUND THEN
          UPDATE gallery_video_projection_states SET backfill_complete = true WHERE id = 1;
          RETURN 0;
        END IF;
        FOR sid IN SELECT DISTINCT status_id FROM preview_cards_statuses WHERE preview_card_id = cid
                   AND (cid > cursor_card OR status_id > cursor_status) ORDER BY status_id LIMIT batch_size
        LOOP
          PERFORM gallery_video_sync_pair(sid, cid);
          cursor_status := sid; n := n + 1;
        END LOOP;
        IF n < batch_size THEN cursor_status := 9223372036854775807; END IF;
        UPDATE gallery_video_projection_states SET last_card_id = cid, last_status_id = cursor_status WHERE id = 1;
        RETURN n;
      END $$;

      CREATE OR REPLACE FUNCTION gallery_video_reconcile_batch(batch_size integer) RETURNS integer
      LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
      DECLARE cursor_card bigint; cursor_status bigint; completed boolean; built boolean; enabled boolean; cid bigint; sid bigint; n integer := 0;
      BEGIN
        PERFORM gallery_video_require_rc();
        IF batch_size IS NULL OR batch_size < 1 OR batch_size > 1000 THEN RAISE EXCEPTION 'batch_size outside 1..1000'; END IF;
        SELECT last_reconcile_card_id, last_reconcile_status_id, reconcile_complete, backfill_complete, ready
          INTO cursor_card, cursor_status, completed, built, enabled FROM gallery_video_projection_states WHERE id = 1 FOR UPDATE;
        IF NOT FOUND OR NOT built OR enabled THEN RAISE EXCEPTION 'reconcile requires completed backfill and readiness off'; END IF;
        IF completed THEN RETURN 0; END IF;
        SELECT preview_card_id INTO cid FROM gallery_video_candidates
          WHERE (preview_card_id, status_id) > (cursor_card, cursor_status) ORDER BY preview_card_id, status_id LIMIT 1;
        IF NOT FOUND THEN
          UPDATE gallery_video_projection_states SET reconcile_complete = true WHERE id = 1;
          RETURN 0;
        END IF;
        PERFORM id FROM preview_cards WHERE id = cid FOR SHARE;
        IF NOT FOUND THEN PERFORM gallery_video_creation_lock('preview_cards', cid); END IF;
        FOR sid IN SELECT status_id FROM gallery_video_candidates WHERE preview_card_id = cid
                   AND (cid > cursor_card OR status_id > cursor_status) ORDER BY status_id LIMIT batch_size
        LOOP
          PERFORM gallery_video_sync_pair(sid, cid);
          cursor_status := sid; n := n + 1;
        END LOOP;
        IF n < batch_size THEN cursor_status := 9223372036854775807; END IF;
        UPDATE gallery_video_projection_states SET last_reconcile_card_id = cid, last_reconcile_status_id = cursor_status WHERE id = 1;
        RETURN n;
      END $$;

      CREATE OR REPLACE FUNCTION gallery_video_reset() RETURNS void
      LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
      BEGIN
        INSERT INTO gallery_video_projection_states(id) VALUES (1) ON CONFLICT (id) DO NOTHING;
        UPDATE gallery_video_projection_states SET backfill_complete = false, reconcile_complete = false,
          last_card_id = 0, last_status_id = 0, last_reconcile_card_id = 0, last_reconcile_status_id = 0 WHERE id = 1 AND NOT ready;
        IF NOT FOUND THEN RAISE EXCEPTION 'disable and drain gallery reads before resetting'; END IF;
      END $$;

      CREATE OR REPLACE FUNCTION gallery_video_truncated() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
      BEGIN
        PERFORM gallery_video_require_rc();
        UPDATE gallery_video_projection_states SET ready = false, backfill_complete = false, reconcile_complete = false,
          last_card_id = 0, last_status_id = 0, last_reconcile_card_id = 0, last_reconcile_status_id = 0 WHERE id = 1;
        RETURN NULL;
      END $$;
      DROP TRIGGER IF EXISTS gallery_video_status_truncated ON statuses;
      CREATE TRIGGER gallery_video_status_truncated AFTER TRUNCATE ON statuses FOR EACH STATEMENT EXECUTE FUNCTION gallery_video_truncated();
      DROP TRIGGER IF EXISTS gallery_video_card_truncated ON preview_cards;
      CREATE TRIGGER gallery_video_card_truncated AFTER TRUNCATE ON preview_cards FOR EACH STATEMENT EXECUTE FUNCTION gallery_video_truncated();
      DROP TRIGGER IF EXISTS gallery_video_assoc_truncated ON preview_cards_statuses;
      CREATE TRIGGER gallery_video_assoc_truncated AFTER TRUNCATE ON preview_cards_statuses FOR EACH STATEMENT EXECUTE FUNCTION gallery_video_truncated();
      DROP TRIGGER IF EXISTS gallery_video_candidates_truncated ON gallery_video_candidates;
      CREATE TRIGGER gallery_video_candidates_truncated AFTER TRUNCATE ON gallery_video_candidates FOR EACH STATEMENT EXECUTE FUNCTION gallery_video_truncated();

      CREATE OR REPLACE FUNCTION gallery_video_set_ready(enable boolean) RETURNS void
      LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
      DECLARE completed boolean; mismatch boolean;
      BEGIN
        PERFORM gallery_video_require_rc();
        IF enable IS NULL THEN RAISE EXCEPTION 'enable must not be NULL'; END IF;
        INSERT INTO gallery_video_projection_states(id) VALUES (1) ON CONFLICT (id) DO NOTHING;
        SELECT backfill_complete AND reconcile_complete INTO completed FROM gallery_video_projection_states WHERE id = 1 FOR UPDATE;
        IF enable THEN
          IF NOT completed THEN RAISE EXCEPTION 'gallery video backfill/reconciliation is incomplete'; END IF;
          IF (SELECT count(*) FROM pg_index WHERE indexrelid IN (
              to_regclass('index_preview_cards_statuses_on_card_status'), to_regclass('index_preview_cards_on_gallery_video'),
              to_regclass('index_gallery_video_candidates_on_pair'), to_regclass('index_gallery_video_candidates_on_account_status'),
              to_regclass('index_gallery_video_candidates_on_card_status')) AND indisvalid AND indisready) <> 5 THEN
            RAISE EXCEPTION 'gallery video indexes are not ready';
          END IF;
          IF (SELECT count(*) FROM pg_trigger WHERE tgname IN ('gallery_video_status_creating','gallery_video_card_creating',
              'gallery_video_status_changed','gallery_video_card_changed','gallery_video_assoc_changed',
              'gallery_video_status_truncated','gallery_video_card_truncated','gallery_video_assoc_truncated','gallery_video_candidates_truncated',
              'gallery_video_status_id_immutable','gallery_video_card_id_immutable') AND tgenabled IN ('O','A')) <> 11 THEN
            RAISE EXCEPTION 'gallery video synchronization triggers are not enabled';
          END IF;
          WITH expected AS MATERIALIZED (
            SELECT DISTINCT pcs.status_id, pcs.preview_card_id, s.account_id
            FROM preview_cards pc JOIN preview_cards_statuses pcs ON pc.id = pcs.preview_card_id
            JOIN statuses s ON s.id = pcs.status_id WHERE pc.type = 2
            AND pc.url ~* '^https://[^/?#@]+([/?#]|$)' AND s.quote_id IS NULL
          ) SELECT EXISTS ((SELECT * FROM expected EXCEPT SELECT status_id, preview_card_id, account_id FROM gallery_video_candidates)
                            UNION ALL (SELECT status_id, preview_card_id, account_id FROM gallery_video_candidates EXCEPT SELECT * FROM expected)) INTO mismatch;
          IF mismatch THEN RAISE EXCEPTION 'gallery video projection mismatch'; END IF;
        END IF;
        UPDATE gallery_video_projection_states SET ready = enable WHERE id = 1;
      END $$;
    SQL

    REMOVE_SQL = <<~SQL.freeze
      DO $$ BEGIN IF EXISTS (SELECT 1 FROM gallery_video_projection_states WHERE ready) THEN RAISE EXCEPTION 'disable and drain gallery reads before removing synchronization'; END IF; END $$;
      DROP TRIGGER gallery_video_status_id_immutable ON statuses;
      DROP TRIGGER gallery_video_card_id_immutable ON preview_cards;
      DROP TRIGGER gallery_video_status_truncated ON statuses;
      DROP TRIGGER gallery_video_card_truncated ON preview_cards;
      DROP TRIGGER gallery_video_assoc_truncated ON preview_cards_statuses;
      DROP TRIGGER gallery_video_candidates_truncated ON gallery_video_candidates;
      DROP TRIGGER gallery_video_status_creating ON statuses;
      DROP TRIGGER gallery_video_card_creating ON preview_cards;
      DROP TRIGGER gallery_video_status_changed ON statuses;
      DROP TRIGGER gallery_video_card_changed ON preview_cards;
      DROP TRIGGER gallery_video_assoc_changed ON preview_cards_statuses;
      DROP FUNCTION gallery_video_status_changed();
      DROP FUNCTION gallery_video_card_changed();
      DROP FUNCTION gallery_video_assoc_changed();
      DROP FUNCTION gallery_video_backfill_batch(integer);
      DROP FUNCTION gallery_video_reconcile_batch(integer);
      DROP FUNCTION gallery_video_reset();
      DROP FUNCTION gallery_video_set_ready(boolean);
      DROP FUNCTION gallery_video_sync_pair(bigint, bigint);
      DROP FUNCTION gallery_video_object_creating();
      DROP FUNCTION gallery_video_immutable_id();
      DROP FUNCTION gallery_video_truncated();
      DROP FUNCTION gallery_video_require_rc();
      DROP FUNCTION gallery_video_creation_lock(text, bigint);
      DROP FUNCTION gallery_video_eligible(integer, varchar);
    SQL
  end
end
