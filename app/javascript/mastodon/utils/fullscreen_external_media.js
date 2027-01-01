import { Map as ImmutableMap, fromJS } from 'immutable';
import { hidePhotoPreview, hideVideoPreview } from 'mastodon/initial_state';

// The card is already obtained and sanitized by Rails. Do not fetch oEmbed
// from the browser, inject its HTML, or instantiate an iframe in the grid.
export const externalMediaItem = status => {
  const card = status?.get('card');
  const type = card?.get('type');
  if (!card || (status.get('quote_id') || status.get('quote')) || (type === 'video' && hideVideoPreview) ||
      (type === 'photo' && hidePhotoPreview) || !['video', 'photo'].includes(type) ||
      (type === 'photo' && !card.get('image'))) return null;
  if (!httpsUrl(card.get('url'))) return null;

  const width = Number(card.get('width'));
  const height = Number(card.get('height'));
  return ImmutableMap({
    id: 'oembed:' + status.get('id'),
    type: type === 'video' ? 'external_video' : 'external_photo',
    preview_url: card.get('image'),
    // Photos use the server-proxied thumbnail, not a new third-party request.
    url: type === 'photo' ? card.get('image') : null,
    description: card.get('title') || '',
    meta: fromJS({ original: { width: width > 0 ? width : 16, height: height > 0 ? height : 9 } }),
    card,
  });
};

export const externalMediaSensitive = status => !!(status?.get('sensitive') || status?.get('spoiler_text'));

function httpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

// Only recognized video player endpoints receive a sandboxed iframe. Unknown
// providers still appear in the gallery with a link to their original page.
// Same-origin (federated) PeerTube requires the canonical embed path. The
// inert template does not fetch embedded resources while extracting a URL.
export const externalPlayerUrl = (card, ownOrigin = typeof window !== 'undefined' ? window.location.origin : null) => {
  if (card?.get('type') !== 'video' || typeof document === 'undefined') return null;
  const link = httpsUrl(card.get('url'));
  if (!link || !card.get('html')) return null;
  const template = document.createElement('template');
  template.innerHTML = card.get('html');
  const frames = template.content.querySelectorAll('iframe');
  if (frames.length !== 1) return null;
  const player = httpsUrl(frames[0].getAttribute('src'));
  if (!player || player.origin === ownOrigin || player.port || player.hostname === 'localhost' ||
      !player.hostname.includes('.') || /^[\d.]+$/.test(player.hostname) || player.hostname.includes(':')) return null;
  const youtube = ['www.youtube.com', 'youtube.com', 'www.youtube-nocookie.com'].includes(player.hostname) &&
    ['www.youtube.com', 'youtube.com', 'm.youtube.com', 'youtu.be'].includes(link.hostname) &&
    /^\/embed\/[a-zA-Z0-9_-]{11}$/.test(player.pathname);
  const vimeo = player.hostname === 'player.vimeo.com' && ['vimeo.com', 'www.vimeo.com'].includes(link.hostname) &&
    /^\/video\/\d+$/.test(player.pathname);
  const peertube = player.origin === link.origin &&
    /^\/videos\/embed\/[a-zA-Z0-9_-]+$/.test(player.pathname);
  if (!youtube && !vimeo && !peertube) return null;
  // Use the privacy-enhanced YouTube player; keep only a deliberate player
  // load, never provider-supplied autoplay flags or arbitrary parameters.
  if (youtube) player.hostname = 'www.youtube-nocookie.com';
  player.search = '';
  player.hash = '';
  return player.href;
};
