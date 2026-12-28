import React from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { ErrorBoundary } from 'react-error-boundary';

import { AppContainer } from '@lark-apaas/client-toolkit/components/AppContainer';
import { ErrorRender } from '@lark-apaas/client-toolkit/components/ErrorRender';

import RoutesComponent from './app.tsx';
import './index.css';
import { createPortal } from 'react-dom';
import { Toaster } from '@client/src/components/ui/sonner';

const CLIENT_BASE_PATH = process.env.CLIENT_BASE_PATH || '/';

// The local Miaoda shell sometimes emits an empty icon URL.
const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
if (icon && !icon.getAttribute('href')) icon.href = CLIENT_BASE_PATH.replace(/\/$/, '') + '/favicon.svg';

const MainApp = () => {
  return (
    <BrowserRouter basename={CLIENT_BASE_PATH}>
      <AppContainer defaultTheme="light">
        <ErrorBoundary
          fallbackRender={({ error, resetErrorBoundary }) => (
            <ErrorRender
              error={error as Error}
              resetErrorBoundary={resetErrorBoundary}
            />
          )}
        >
          <RoutesComponent />
          {createPortal(<Toaster position="top-right" offset={64} closeButton />, document.body)}
        </ErrorBoundary>
      </AppContainer>
    </BrowserRouter>
  );
};

// The development preview can evaluate the entry twice during a hot update.
// Keep one React tree per container so the second run cannot replace an active editor.
const container = document.getElementById('root')! as HTMLElement & {
  procurementRoot?: ReturnType<typeof createRoot>;
};
if (!container.procurementRoot) {
  container.procurementRoot = createRoot(container);
  container.procurementRoot.render(<MainApp />);
}
