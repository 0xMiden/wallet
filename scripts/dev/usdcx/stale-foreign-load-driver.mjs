import { runStaleForeignLoad } from './stale-foreign-load-core.mjs';
import * as sdk from './stale-foreign-load-sdk-stand-in.mjs';

await runStaleForeignLoad(sdk);
