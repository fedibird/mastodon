import { parseWebUIData } from 'mastodon/web_ui_assets';

// Keep boot data independent of application state. Lightweight entry points can read
// authentication and scalar preferences without pulling in status rendering.
const element = document.getElementById('initial-state');
const initialState = element && parseWebUIData(element.textContent);

export default initialState;
