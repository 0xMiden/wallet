// The ESLint settings of the operator dashboard. The root config resolves imports with the root tsconfig.json, which
// does not know the `@/` alias of this app (tsconfig.json here: `paths`). This file adds the tsconfig of the app to the
// TypeScript resolver. ESLint merges it with the root config for every file under admin-app/.
const path = require('node:path');

module.exports = {
  settings: {
    'import/resolver': {
      typescript: { project: [path.join(__dirname, 'tsconfig.json')] }
    }
  }
};
