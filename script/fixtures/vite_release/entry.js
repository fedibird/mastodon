import { install } from 'offline-plugin/runtime';

install();
window.loadFeature = () => import('./feature').then(module => module.release);
