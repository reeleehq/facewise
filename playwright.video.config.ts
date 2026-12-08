/**
 * The video e2e alone (`npm run test:e2e:video`): the same browsers and harness as
 * `playwright.config.ts`, without fetching the face models, which the video passes do not load
 * (their detector is a stub). `npm run test:e2e` runs it too, with everything else.
 */
import { defineConfig } from '@playwright/test';
import base from './playwright.config';

const VITE = 'npx vite --config e2e/vite.config.ts';
const server = Array.isArray(base.webServer) ? base.webServer[0] : base.webServer!;

// never a server some other checkout left running on the same port
export default defineConfig({ ...base, testMatch: 'video.spec.ts', webServer: { ...server, command: VITE, reuseExistingServer: false } });
