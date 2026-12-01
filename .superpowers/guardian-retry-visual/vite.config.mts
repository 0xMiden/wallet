import base from '../../playwright/visual/one-click/vite.config.mts';

export default {
  ...base,
  root: import.meta.dirname,
  server: { ...base.server, port: 5198 }
};
