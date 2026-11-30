import { mountStandaloneSettings } from './standalone-settings.ts';

const root=document.getElementById('fishbrain-settings-root');
if(root)mountStandaloneSettings(root);
