import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import ErrorBoundary from './ErrorBoundary'
import SignInGate from './components/SignInGate'
import DefaultsLoader from './components/DefaultsLoader'
import TabOverview from './components/TabOverview'
import { hideBrokenPictures } from './lib/brokenPictures'

// Loaded by main.tsx once your window settings are in (lib/prefs.ts).
hideBrokenPictures()
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <SignInGate>
        <DefaultsLoader>
          {/* The Mac app's tab overview is a page of its own, over a window's tabs. */}
          {location.pathname === '/tab-overview' ? <TabOverview /> : <App />}
        </DefaultsLoader>
      </SignInGate>
    </ErrorBoundary>
  </StrictMode>,
)