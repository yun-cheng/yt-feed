import './index.css'
import { restorePrefs } from './lib/prefs'

// Your window settings from your other Macs go in before anything reads them:
// the app's code is loaded only after (start.tsx).
void restorePrefs().finally(() => import('./start'))
