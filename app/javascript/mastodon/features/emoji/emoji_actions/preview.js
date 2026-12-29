import unicodeMapping from '../emoji_unicode_mapping_light';

// A preview is display-only. The typed reference remains the identity; neither
// the image URL nor its text is sent back as an emoji reference.
export function buildEmojiActionsPreview(reference, resolved, anchor) {
  if (!reference) {
    return null;
  }

  const detail = resolved?.detail || {};
  const current = resolved?.reference || reference;
  const anchorImage = anchor?.matches?.('img') ? anchor : anchor?.querySelector?.('img');
  const existingSrc = anchorImage?.currentSrc || anchorImage?.getAttribute('src') || null;

  if (current.kind === 'unicode') {
    const native = current.native;
    const shortcode = unicodeMapping[native]?.shortCode;

    return {
      native,
      imageSrc: existingSrc || detail.image?.src || null,
      name: detail.label || null,
      shortcode: shortcode ? `:${shortcode}:` : null,
    };
  }

  if (current.kind !== 'custom') {
    return null;
  }

  const emoji = detail.emoji || {};
  // Enlarge the actual visible glyph first, not a different row reused under a shortcode.
  const imageSrc = existingSrc || emoji.static_url || emoji.url || null;

  // No new remote fetch just to supply a preview: an unfetched remote emoji
  // stays metadata-only instead of inventing a preview or fetching its URL.
  if (!imageSrc) {
    return null;
  }

  const shortcode = current.shortcode || emoji.shortcode;
  const suffix = current.scope === 'remote' && current.domain ? `@${current.domain}` : '';

  return {
    native: null,
    imageSrc,
    name: emoji.alternate_name || null,
    shortcode: shortcode ? `:${shortcode}${suffix}:` : null,
  };
}

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

// Keep the original full-size priority. If none fits, use the largest
// available square for the glyph, breaking ties by available area.
export function positionEmojiActionsPreview(menu, preview, viewport, anchor) {
  if (!menu || !preview || !viewport || !preview.width || !preview.height) {
    return null;
  }

  // A long press can leave the emoji between the menu and the preview.
  // Prefer a clear anchor, but keep the preview if space is exhausted.
  if (anchor?.width && anchor?.height) {
    const bounds = {
      left: Math.min(menu.left, anchor.left),
      right: Math.max(menu.right, anchor.right),
      top: Math.min(menu.top, anchor.top),
      bottom: Math.max(menu.bottom, anchor.bottom),
    };
    const clear = fitPreview(menu, preview, viewport, bounds);
    if (clear) return clear;
  }

  return fitPreview(menu, preview, viewport, menu);
}

function fitPreview(menu, preview, viewport, bounds) {
  const edge = 8;
  const gap = 8;
  const maxWidth = Math.min(preview.width, viewport.width - 2 * edge);
  const maxHeight = Math.min(preview.height, viewport.height - 2 * edge);
  // Extremely short windows still need one 40px action plus menu borders.
  const minSize = clamp(Math.floor((viewport.height - 50) / 2) - edge - gap, 32, 64);
  const candidates = [
    ['above', maxWidth, bounds.top - edge - gap],
    ['right', viewport.width - bounds.right - edge - gap, maxHeight],
    ['left', bounds.left - edge - gap, maxHeight],
    ['below', maxWidth, viewport.height - bounds.bottom - edge - gap],
  ];

  let best = null;
  for (const [side, spaceX, spaceY] of candidates) {
    const width = Math.min(maxWidth, spaceX);
    const height = Math.min(maxHeight, spaceY);
    const size = Math.min(width, height);
    if (size < minSize) continue;

    const position = {
      left: clamp(menu.left + (menu.width - width) / 2, edge, viewport.width - width - edge) - menu.left,
      top: clamp(menu.top, edge, viewport.height - height - edge) - menu.top,
    };

    if (side === 'above') position.top = bounds.top - menu.top - height - gap;
    if (side === 'below') position.top = bounds.bottom - menu.top + gap;
    if (side === 'left') position.left = bounds.left - menu.left - width - gap;
    if (side === 'right') position.left = bounds.right - menu.left + gap;

    if (width === preview.width && height === preview.height) return position;
    if (!best || size > best.size || (size === best.size && width * height > best.area)) {
      best = { size, area: width * height, position: { ...position, width, height } };
    }
  }

  return best?.position || null;
}
