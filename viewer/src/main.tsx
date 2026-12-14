import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { installDiagnostics } from './diagnostics.js';
import './styles.css';

// Stall watchdog (always on: console + localStorage report) and, on preview
// builds or with `?debug`, the on-screen diagnostics panel. Installed before the
// app renders so a hang on the loading screen is observed too.
installDiagnostics(
  ((import.meta.env.VITE_FITSGL_DATASET as string | undefined) ?? '') !== '' ||
    new URLSearchParams(window.location.search).has('debug'),
);

const root = document.getElementById('root');
if (root === null) throw new Error('@fitsgl/viewer: #root element is missing');

// No StrictMode here: this is the production viewer, not a test harness, and the
// dev double-mount would needlessly spin up the WebGL context twice.
createRoot(root).render(<App />);
