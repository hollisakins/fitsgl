import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { installDiagnostics } from './diagnostics.js';
import './styles.css';

// Page-level event capture, the stall watchdog, and `window.__fitsgl`. Installed
// before the app renders so a hang on the loading screen is observed too.
installDiagnostics();

const root = document.getElementById('root');
if (root === null) throw new Error('@fitsgl/viewer: #root element is missing');

// No StrictMode here: this is the production viewer, not a test harness, and the
// dev double-mount would needlessly spin up the WebGL context twice.
createRoot(root).render(<App />);
