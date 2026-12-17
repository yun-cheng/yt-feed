import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import ErrorBoundary from './ErrorBoundary'
import SignInGate from './components/SignInGate'
import DefaultsLoader from './components/DefaultsLoader'

// Loaded by main.tsx once your window settings are in (lib/prefs.ts).
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <SignInGate>
        <DefaultsLoader>
          <App />
        </DefaultsLoader>
      </SignInGate>
    </ErrorBoundary>
  </StrictMode>,
)