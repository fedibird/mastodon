# frozen_string_literal: true

require 'rails_helper'

RSpec.describe GalleryVideoProjection::Schema do
  def sql(statement)
    ApplicationRecord.connection.select_value(statement)
  end

  def pairs(card)
    ApplicationRecord.connection.select_rows("SELECT status_id, account_id FROM gallery_video_candidates WHERE preview_card_id=#{Integer(card.id)} ORDER BY status_id")
  end

  def raw_assoc(status_id, card_id)
    ApplicationRecord.connection.execute("INSERT INTO preview_cards_statuses(status_id,preview_card_id) VALUES (#{Integer(status_id)},#{Integer(card_id)})")
  end

  def rejected(statement)
    expect do
      ApplicationRecord.transaction(requires_new: true) { sql(statement) }
    end.to raise_error(ActiveRecord::StatementInvalid)
  end

  it 'synchronizes shared card type and URL, quote removal, owner move and direct delete' do
    first = Fabricate(:status)
    second = Fabricate(:status, quote: first)
    card = Fabricate(:preview_card, type: :link, url: 'https://example.invalid/video')
    first.preview_cards << card
    second.preview_cards << card
    expect(pairs(card)).to be_empty
    card.update_columns(type: PreviewCard.types.fetch('video'))
    expect(pairs(card)).to eq [[first.id, first.account_id]]
    second.update_columns(quote_id: nil)
    expect(pairs(card)).to match_array([[first.id, first.account_id], [second.id, second.account_id]])
    card.update_columns(url: 'http://example.invalid/video')
    expect(pairs(card)).to be_empty
    card.update_columns(url: 'https://example.invalid/new-video')
    owner = Fabricate(:account)
    first.update_columns(account_id: owner.id)
    expect(pairs(card)).to match_array([[first.id, owner.id], [second.id, second.account_id]])
    PreviewCard.where(id: card.id).delete_all
    expect(pairs(card)).to be_empty
  end

  it 'retains a pair until the last duplicate association is deleted' do
    status = Fabricate(:status)
    card = Fabricate(:preview_card, type: :video, url: 'https://example.invalid/duplicate')
    2.times { raw_assoc(status.id, card.id) }
    expect(pairs(card)).to eq [[status.id, status.account_id]]
    ApplicationRecord.connection.execute("DELETE FROM preview_cards_statuses WHERE ctid IN (SELECT ctid FROM preview_cards_statuses WHERE status_id=#{status.id} AND preview_card_id=#{card.id} LIMIT 1)")
    expect(pairs(card)).to eq [[status.id, status.account_id]]
    status.preview_cards.clear
    expect(pairs(card)).to be_empty
  end

  it 'ignores orphan links until their missing status/card is restored' do
    status = Fabricate(:status)
    card = Fabricate(:preview_card, type: :video, url: 'https://example.invalid/orphan')
    orphan_status_id = 1234
    orphan_card_id = 5678
    raw_assoc(orphan_status_id, card.id)
    raw_assoc(status.id, orphan_card_id)
    expect(pairs(card)).to be_empty
    repaired_status = Fabricate(:status, id: orphan_status_id)
    repaired_card = Fabricate(:preview_card, id: orphan_card_id, type: :video, url: 'https://example.invalid/repaired')
    expect(pairs(card)).to eq [[repaired_status.id, repaired_status.account_id]]
    expect(pairs(repaired_card)).to eq [[status.id, status.account_id]]
    Status.unscoped.where(id: repaired_status.id).delete_all
    expect(pairs(card)).to be_empty
  end

  it 'backfills and reconciles in resumable batches, refuses incomplete/mismatched readiness and resets safely' do
    first = Fabricate(:status)
    second = Fabricate(:status)
    third = Fabricate(:status)
    card = Fabricate(:preview_card, type: :video, url: 'https://example.invalid/backfill')
    [first, second, third].each { |status| status.preview_cards << card }
    ApplicationRecord.connection.execute('DELETE FROM gallery_video_candidates')
    ApplicationRecord.connection.execute("INSERT INTO gallery_video_candidates(status_id,preview_card_id,account_id) VALUES (999,#{card.id},#{first.account_id})")
    expect(GalleryVideoProjectionState.ready?).to be false
    rejected('SELECT gallery_video_set_ready(true)')
    rejected('SELECT gallery_video_backfill_batch(NULL)')
    10.times do
      sql('SELECT gallery_video_backfill_batch(1)')
      break if GalleryVideoProjectionState.find(1).backfill_complete
    end
    expect(GalleryVideoProjectionState.find(1).backfill_complete).to be true
    expect(pairs(card)).to include([first.id, first.account_id], [second.id, second.account_id], [third.id, third.account_id])
    rejected('SELECT gallery_video_set_ready(true)')
    10.times do
      sql('SELECT gallery_video_reconcile_batch(1)')
      break if GalleryVideoProjectionState.find(1).reconcile_complete
    end
    expect(pairs(card)).to match_array([[first.id, first.account_id], [second.id, second.account_id], [third.id, third.account_id]])
    sql('SELECT gallery_video_set_ready(true)')
    expect(GalleryVideoProjectionState.ready?).to be true
    rejected('SELECT gallery_video_reset()')
    rejected("UPDATE statuses SET id = #{first.id + 1} WHERE id = #{first.id}")
    rejected("UPDATE preview_cards SET id = #{card.id + 1} WHERE id = #{card.id}")
    ApplicationRecord.connection.execute('TRUNCATE gallery_video_candidates')
    expect(GalleryVideoProjectionState.ready?).to be false
    sql('SELECT gallery_video_set_ready(false)')
    sql('SELECT gallery_video_reset()')
    expect(GalleryVideoProjectionState.find(1)).to have_attributes(ready: false, backfill_complete: false, reconcile_complete: false, last_card_id: 0)
  end
end
